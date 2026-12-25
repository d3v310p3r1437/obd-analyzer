# Алсын командын протокол v1

Апп, backend, firmware гурвын нийтлэг гэрээ. Хэрэгжүүлэлт бүр `test-vectors/`-ийн вектороор тэнцэх ёстой.

## 1. Командууд (whitelist)
| Код | SMS | Нэр | Эрсдэл | Шаардлага |
|---|---|---|---|---|
| STATUS | STA | Төлөв (хүчдэл, түгжээ, байршил, мотор) | Бага | T2 |
| LOCATE | GPS | Байршил | Бага | T2 |
| LOCK | LCK | Түгжих | Дунд | T3 профайл |
| UNLOCK | UNL | Онгойлгох | Өндөр | T3 профайл + биометр |
| MIRROR_FOLD | MFD | Толь эвхэх | Бага | T3 профайл |
| MIRROR_UNFOLD | MUF | Толь дэлгэх | Бага | T3 профайл |
| ENGINE_START | EST | Асаах | Өндөр | Remote-start модуль + биометр |
| ENGINE_STOP | ESP | Унтраах | Дунд | Зөвхөн remote-start-аар асаасан үед |

Урьдчилсан нөхцөлийг `SECURITY.md §2`-оос харна. Шинэ команд нэмэхэд spec, SECURITY, firmware whitelist, векторуудыг зэрэг өөрчилнө.

## 2. Түлхүүр гарган авах
```
K_dev   = 32 байт санамсаргүй (үйлдвэрт provisioning хийхэд)
K_user  = HKDF-SHA256(ikm = K_dev, salt = "OBDA-v1", info, L = 32)
info    = "sms|" + user_id + "|" + epoch                 (gen = 0)
        = "sms|" + user_id + "|" + epoch + "|" + gen     (gen ≥ 1)
kid     = богино ID (≤ 8 тэмдэгт [0-9a-z]), сервер оноож төхөөрөмжид (user_id, epoch, gen, role)-г синк хийнэ
```
Төхөөрөмж `kid → (user_id, epoch, gen, role, last_ctr, revoked)` хүснэгтийг NVS-д хадгална. Энэ хүснэгтийг зөвхөн серверийн гарын үсэгтэй MQTT мессежээр шинэчилнэ.

**Түлхүүрийн үе `gen` (2026-12-24, `SECURITY-REVIEW`, эзэмшигч баталсан засвар):** хэрэглэгч (төхөөрөмж тутамд) бүрийн
u32 тоо, анхдагч 0. "Энэ утас алдагдсан" (`POST /v1/devices/:id/sms-key/lost`, §7.1) нь тухайн хэрэглэгчийн `gen`-ийг +1
болгоно → шинэ K_user ба шинэ kid; хуучин kid нь дараагийн kid хүснэгтэд (§9) `revoked` болж, алдсан утасны түлхүүр
машин дээр ажиллахаа болино. Epoch-оос ялгаатай нь бусад хэрэглэгчийн түлхүүрт нөлөөлөхгүй. `gen` хэзээ ч буурахгүй,
тэглэгдэхгүй (unbind-д ч). `gen = 0` нь өмнөх 3 талбартай info-г яг хэвээр ашиглана, тиймээс одоо байгаа түлхүүр,
kid, векторууд өөрчлөгдөхгүй; `user_id`-д `|` байхгүй, epoch ба gen нь аравтын тоо тул 3 ба 4 талбартай info хэзээ ч
давхцахгүй.

## 3. SMS формат (GSM-7, ≤ 160 тэмдэгт)
```
<ver>.<cmd>.<kid>.<ctr>.<ts>.<mac>
ver = "1"
cmd = STA|GPS|LCK|UNL|MFD|MUF|EST|ESP
ctr = аравтын бүхэл тоо, kid тус бүрд хатуу өсөх
ts  = unix секунд (апп-ын цаг); 0 = тодорхойгүй (UNL, EST-д хориотой — §10.6)
mac = base64url( HMAC-SHA256(K_user, "OBDA-SMS|" + device_id + "|" + body)[0:16] ), padding-гүй (22 тэмдэгт)
body = "<ver>.<cmd>.<kid>.<ctr>.<ts>"
```
**Төхөөрөмжийн шалгах дараалал** (тогтмол хугацаат харьцуулалт ашиглана):
1. Формат parse хийх → алдаатай бол чимээгүй хаяна (хариу өгөхгүй).
2. `kid` бүртгэлтэй, хүчингүй болоогүй эсэх.
3. MAC шалгах.
4. `ctr > last_ctr` эсэх → `last_ctr`-ийг шинэчилж NVS-д commit хийх (гүйцэтгэхээс өмнө).
5. Цаг (§10.6): UNL, EST-д `ts = 0` → `EXPIRED`. Төхөөрөмжийн цаг итгэмжтэй (§10.3) бөгөөд `ts ≠ 0` бол `|now − ts| ≤ 300` эсэх.
6. Эрх (role), UNL/EST-д итгэмжтэй цаг (§10.5, үгүй бол `PRECOND`/`CLOCK_UNTRUSTED`), interlock шалгах → гүйцэтгэх.

**Хариу SMS** (илгээгч дугаар руу биш, kid-д бүртгэлтэй дугаар руу):
```
1.R.<cmd>.<ctr>.<status>.<data>.<mac>
status = OK | DENIED | PRECOND | UNSUPPORTED | BUSY | ERROR
data   = командаас хамаарна, "-" = хоосон (жишээ: GPS → "47.9184,106.9177", STA → "v12.6,L1,E0")
mac    = HMAC(K_user, "OBDA-SMS-R|" + device_id + "|" + body)[0:16], base64url
```

## 4. MQTT
Topic-ууд (EMQX ACL: төхөөрөмж зөвхөн өөрийн `{device_id}` дээр):
```
v1/dev/{device_id}/cmd        server → device   QoS1
v1/dev/{device_id}/ack        device → server   QoS1  (хүлээн авсан)
v1/dev/{device_id}/result     device → server   QoS1
v1/dev/{device_id}/state      device → server   QoS1, retained
v1/dev/{device_id}/telemetry  device → server   QoS0
v1/dev/{device_id}/event      device → server   QoS1  (alert, last-gasp; remote_start_overdue — 2026-12-24, backend хараахан хүлээж авахгүй)
v1/dev/{device_id}/admin      server → device   QoS1  (kid sync, revoke, ota)
```
Командын payload (CBOR эсвэл JSON; v1 = JSON, canonical: түлхүүрүүд цагаан толгойн дарааллаар, зай авахгүй):
```json
{"cmd":"LOCK","cmd_id":"<uuid>","ctr":1024,"device_id":"OBDA0000000001",
 "expires_at":1727600030,"issued_at":1727600000,"kid":"7f3a1","params":{},"v":1}
```
Гарын үсэг: `sig = ECDSA-P256-SHA256(server_sk, canonical_json)`, `r || s` (64 байт, `s ≤ n/2`) → `{"payload": <above>, "sig": "<base64url>"}`. Дэлгэрэнгүй: §6 дүгнэлт 7, 10.
Төхөөрөмж: гарын үсэг → device_id → server counter → хугацаа (§10.4) → interlock гэсэн дарааллаар шалгана.
UNLOCK, ENGINE_START-д итгэмжтэй цаг заавал (§10.5).
`cmd_id`-ийн сүүлийн 64-ийг санаж, давхар ирвэл өмнөх үр дүнг дахин илгээнэ.

## 5. Test vectors (Python stdlib + `cryptography`-оор шалгасан)
Файл: `test-vectors/sms-v1.json`
```
K_dev    = 000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f
device_id= OBDA0000000001   user_id = u_7f3a   epoch = 1   kid = 7f3a1
K_user   = 5c179a568f4edc81b67a2329375fffd8f9dc0a096ea013ab3628078adb72876d
1.LCK.7f3a1.142.1727600000.8pzbS0LaU3lMGvKVZPf5Cg
1.STA.7f3a1.143.1727600100.jOSrxI47HCpordV2Yp3IBg
1.GPS.7f3a1.144.0.yBoH2WLHbucgHVD42gAGNg
```
Хариу SMS болон MQTT гарын үсгийн векторуудыг TASK P0-05-д нэмсэн (доор).
Сөрөг векторууд (буруу MAC, хуучин ctr, өөр device_id, буруу формат) заавал байна.

**P0-05-аар нэмэгдсэн** (`test-vectors/gen/gen_vectors.py` — Python stdlib + `cryptography`, TS-ээс хамааралгүй лавлах хэрэгжүүлэлт):
- `sms-v1.json`: 8 командын вектор, `key_derivation` (epoch 2, өөр user), `reply_vectors`, `negative_vectors` (context + хүлээгдэх `expect` код), `negative_reply_vectors`.
- `mqtt-v1.json`: canonical JSON, ECDSA P-256 гарын үсэг (RFC 6979 A.2.5-ийн **туршилтын** түлхүүр), сөрөг векторууд (high-S, r/s хүрээнээс гадуур г.м.).
- `expect` кодууд — SMS: `OK FORMAT UNKNOWN_KID REVOKED BAD_MAC REPLAY EXPIRED`; MQTT: `OK FORMAT BAD_SIGNATURE SCHEMA WRONG_DEVICE REPLAY EXPIRED`.
- 2026-12-23 (§10.6): `sms-v1.json` `negative_vectors`-д `ts = 0`-тэй UNL (итгэмжтэй цаг) ба EST (итгэмжгүй цаг) → `EXPIRED` гэсэн 2 вектор нэмсэн. Формат өөрчлөгдөөгүй.
- 2026-12-24 (§2 `gen`, §9.2 floor): `sms-v1.json` `key_derivation`-д `gen`, `info`-той 3 вектор (gen 0 = эх вектор,
  gen 1, gen = u32 max), `negative_vectors`-д "өөр gen-ий түлхүүр → `BAD_MAC`". `kid-table-v1.json`-д 2 вектор
  ("lost phone", u32 хязгаар) ба `gen`/`ctr_floor`/`mqtt_ctr_floor`-ийн 10 сөрөг вектор. Хуучин векторууд өөрчлөгдөөгүй.

## 6. v1 тодруулга — САНАЛ (P0-05, `SECURITY-REVIEW` хүлээгдэж буй)
Spec-д тодорхойгүй байсан, TS хэрэгжүүлэлт болон векторуудад дараах шийдлийг баримталсан. Хүн хянаж батлах хэрэгтэй.
1. `ctr`, `ts`: u32 (0…4294967295), тэргүүлэх тэггүй аравтын бичлэг (`0142` → FORMAT).
2. `kid`: `[0-9a-z]{1,8}`; `device_id`, `user_id`: `[A-Za-z0-9_-]{1,64}` (`|` тусгаарлагч MAC/HKDF оролтод давхцахгүйн тулд).
3. `mac`: яг 22 тэмдэгт, канон base64url (ашиглагдаагүй сүүлийн битүүд 0). SMS ≤ 160 тэмдэгт; урд/хойд зай, мөр шилжилт → FORMAT (модемын давхарга trim хийнэ).
4. Хариу SMS-ийн `data`: `[0-9A-Za-z.,:+_-]+` — `.` агуулж болно (GPS), тиймээс parse: эхний 5 талбар + сүүлийн талбар (mac), дундах бүх хэсэг = data.
5. Хариу MAC-ийн домэйн `OBDA-SMS-R` нь хүсэлтийн `OBDA-SMS`-ээс ялгаатай (хүсэлтийн MAC-ийг хариу болгож дахин ашиглах боломжгүй — вектороор шалгасан).
6. Canonical JSON-ийн утгын хүрээ: null, bool, **зөвхөн safe integer** (float, −0 хориотой), lone surrogate-гүй string, array, түлхүүр нь ASCII `[A-Za-z0-9_]` object. Escape нь `JSON.stringify` / Python `json.dumps(ensure_ascii=False)`-тэй адил. Ингэснээр C хэрэгжүүлэлт byte-ээр тэнцэхэд хялбар.
7. Envelope яг `payload`, `sig` гэсэн 2 түлхүүртэй; `sig` = 64 байт (`r || s`, big-endian). ECDSA P-256 / SHA-256 шалгалт strict: `1 ≤ r < n`, `1 ≤ s ≤ n/2` (low-S — нэг мессежид ганц хүчинтэй гарын үсэг), pinned түлхүүр нь uncompressed SEC1 (`04 || X || Y`, 65 байт) бөгөөд муруй дээрх цэг байх ёстой.
8. Payload schema: `v = 1`, `cmd` whitelist, `cmd_id` UUID, `params` утга нь string/int/bool, `expires_at ≥ issued_at`, илүү талбар хориотой (гарын үсэг зөв байсан ч → SCHEMA).
9. QoS1 давтан хүргэлт нь counter шалгалтад REPLAY болно. Firmware REPLAY үед `cmd_id`-г сүүлийн 64-ийн cache-аас хайж, өмнөх үр дүнг дахин илгээнэ (§4-тэй нийцүүлсэн дараалал).
10. **Шийдвэрлэсэн (2026-12-17, P3-05):** mbedTLS 3.6.2 (ESP-IDF v5.4.1) Ed25519-гүй нь эх кодоор батлагдсан тул MQTT гарын үсгийг Ed25519-өөс **ECDSA P-256 / SHA-256** болгосон. Firmware нэмэлт сангүй mbedTLS-ээр шалгана (CLAUDE.md дүрэм 5 хэвээр). Сервер детерминист гарын үсэг (RFC 6979) зурж, `s`-ийг доод хагаст шилжүүлнэ, тул ижил payload-д гарын үсэг үргэлж ижил (вектор давтагдана). Төхөөрөмж ашиглалтад ороогүй тул `v` = 1 хэвээр.

## 7. Санал: REST API (P4-01) — `SECURITY-REVIEW` хүлээгдэж буй
> P4-01-ээр нэмсэн санал. Апп (P4-05) болон backend (`apps/backend/src/commands/`)-ийн гэрээ. Хүн хянаж батлах хэрэгтэй.
> §1–§6-г өөрчлөөгүй.

### 7.1 Endpoint-ууд
Бүгд `Authorization: Bearer <access token>` шаардана (`/v1/devices`-тэй ижил). Төхөөрөмж дуудагчид claim хийгдсэн байх ёстой.

| Method | Зам | Хариу |
|---|---|---|
| POST | `/v1/devices/:deviceId/commands` | `202` → `CommandView` |
| GET | `/v1/devices/:deviceId/commands/:commandId` | `CommandView` |
| GET | `/v1/devices/:deviceId/commands?limit=1..50&cursor=` | `{ "items": CommandView[], "nextCursor": string \| null }` (шинэ нь эхэнд; анхдагч limit 20) |
| POST | `/v1/devices/:deviceId/sms-key/lost` | `200` → `{ deviceId, revokedKid, kid, epoch, gen }` — "энэ утас алдагдсан" (§2 `gen`): зөвхөн эзэмшигч өөрийн түлхүүрт; үргэлж `smskey-revoke:<deviceId>` step-up; `KID_SYNC` унтраалттай бол `503 kid_sync_not_configured`; цагт ≤ `SMS_KEY_MAX_ISSUES_PER_HOUR` |

POST-ийн бие (илүү талбар → `400 invalid_request`):
```json
{"command":"ENGINE_START","params":{"garage_ack":true},"confirm":true,"idempotencyKey":"k3J9-x2Qw_8mPz71aa"}
```
- `command` — §1-ийн 8 кодын нэг. Өөр → `400 invalid_command`.
- `params` — зөвхөн `ENGINE_START`: `{"garage_ack": true}` заавал (SECURITY §2 тодруулга 4). Бусад команд параметргүй. Өөр түлхүүр/утга → `400 invalid_command`. Ажиллах хугацааг төхөөрөмж өөрөө хязгаарлана (≤ 15 мин), параметр байхгүй.
- `confirm: true` — `UNLOCK`, `ENGINE_START`, `ENGINE_STOP`-д заавал (апп биометр/PIN-ий дараа л тавина); байхгүй → `400 confirm_required`. `false` утга → `400 invalid_request`.
- `idempotencyKey` — `[A-Za-z0-9_-]{16,64}`, хэрэглэгч + төхөөрөмж тутамд давтагдашгүй. Ижил түлхүүрээр дахин ирвэл (хязгаар, гарын үсэг, илгээлтгүй) анхны командыг буцаана; өөр команд/параметртэй бол `409 idempotency_conflict`.

`CommandView`:
```json
{"commandId":"<uuid = cmd_id>","command":"LOCK","status":"rejected","reason":"SPEED_NOT_ZERO","channel":"mqtt",
 "createdAt":"2026-12-19T08:00:00.000Z","updatedAt":"…","expiresAt":"…","result":{"batteryMv":12600,"locked":true}}
```
- `status`: `queued` (хадгалсан, брокерт өгөөгүй) → `sent` (QoS1 publish) → `acked` (төхөөрөмж хүлээн авсан) → `succeeded` | `rejected` | `failed`; эсвэл `expired`.
- `reason`: төхөөрөмжийн шалтгаан (interlock код г.м.) эсвэл серверийн: `NO_ACK` (хугацаанд ack ирээгүй), `NO_RESULT` (ack-ийн дараа хариу ирээгүй), `PUBLISH_FAILED`.
- `result`: зөвхөн `succeeded` үед, STATUS: `batteryMv`, `locked`, `engineRunning`, `ignition`; LOCATE: `latE7`, `lonE7` (зөвхөн байршлын зөвшөөрөлтэй үед хадгалж, харуулна).

Алдаа: `400 invalid_request` / `invalid_command` / `confirm_required` / `invalid_id`, `404 not_found` (байхгүй, өөрийнх биш, claim хийгдээгүй төхөөрөмж ба команд — ялгахгүй), `409 device_inactive` / `idempotency_conflict`, `429 rate_limited` + `Retry-After` (секунд), `503 signer_not_configured` / `transport_not_configured` / **`signer_unavailable`** (гарын үсгийн үйлчилгээ (KMS) алдаа өгсөн; COMMAND-API-д нэмэгдсэн цорын ганц код).

### 7.2 Сервер дээрх дараалал
1. Shape (zod) → whitelist ба параметр → эзэмшил (404) → `status = active` (409) → `confirm` → idempotency.
2. Signer тохируулсан эсэх, MQTT transport байгаа эсэх (503) → rate limit (429).
3. `ctr = max(last_ctr + 1, unix_now)` — төхөөрөмж тутмын, хэзээ ч буурахгүй, unbind-д ч устгахгүй (`device_command_counters`). `cmd_id` = шинэ UUIDv4. `issued_at = unix_now`, `expires_at = issued_at + 30` (`COMMAND_TTL_SECONDS`, 10…120).
4. `kid` = HMAC(серверийн түлхүүр, device_id | user_id | key_epoch [| gen])-ийн эхний 40 бит, 8 тэмдэгт `[0-9a-v]` (§2-ын `[0-9a-z]{1,8}` дотор; `gen = 0` бол өмнөх шигээ 4 хэсэг). Нэг эзэмшлийн хугацаанд тогтмол, unbind/шилжүүлэлтэд (epoch +1) ба утас алдагдахад (`gen` +1) өөрчлөгдөнө.
5. `CommandSigner` порт (KMS) §4-ийн дагуу гарын үсэг зурна (`@obda/protocol` `signCommand`-той byte-ээр ижил байх ёстой) → бичлэг + аудит → `v1/dev/{device_id}/cmd` руу QoS1, retain-гүй publish (offline үед дараалалд тавихгүй).

### 7.3 Төхөөрөмжийн хариу (MQTT bridge, `$share/obda/v1/dev/+/{ack,result}`)
Хэлбэр, шалгалт, data-ийн буулгалт — §8 (firmware ба backend-ийн нэг формат).
- `status` (§3-ын үгс): `OK` → `succeeded`; `DENIED`/`PRECOND`/`UNSUPPORTED`/`BUSY` → `rejected`; `ERROR` → `failed`. `reason` байхгүй бол статусын үг шалтгаан болно.
- Хугацаа нь дууссан (`expired`) командад хожуу ирсэн ack-ийг авахгүй, харин result-ийг авна (төхөөрөмж гүйцэтгэсэн/татгалзсан нь үнэн). Давтан хариу (QoS1, `replay`) эцсийн төлөвтэй командыг өөрчлөхгүй. Нэг төхөөрөмжөөс минутад ≤ 60 хариу, ≤ 2 KiB.
- Хугацааны ажил (`command-expiry`, 15 сек тутамд): `queued`/`sent` нь `expires_at`-аас хойш → `expired NO_ACK`; `acked` нь түүнээс 2 мин хойш (`COMMAND_RESULT_TIMEOUT_SECONDS`) → `expired NO_RESULT`.

### 7.4 Rate limit (анхдагч, `SECURITY.md §2` тодруулга 7 ба §3-тай нийцүүлсэн)
| Хүрээ | Хязгаар |
|---|---|
| Төхөөрөмж, бүх команд | 6 / мин (kid тутам ≤ 6/мин) |
| Төхөөрөмж, STATUS/LOCATE | 1 / сек, 6 / мин |
| Төхөөрөмж, LOCK/UNLOCK/MIRROR_* | 1 / 2 сек, 4 / мин |
| Төхөөрөмж, ENGINE_START | 1 / мин, 2 / 30 мин, 3 / 24 цаг |
| Төхөөрөмж, ENGINE_STOP | 6 / 10 мин (аюулгүй чиглэл тул зөвхөн хүчирхийллийн хязгаар) |
| Хэрэглэгч, бүх төхөөрөмж | 20 / мин, 200 / өдөр |

Тогтмол цонх (fixed window). Idempotent давталт хязгаарт тооцогдохгүй. Төхөөрөмж өөрөө дахин шалгана.

**Эзэмшигчийн нөөц (2026-12-24, `SECURITY-REVIEW`):** төхөөрөмжийн хязгаарууд (дээрх) бүх хэрэглэгчид нийтлэг (машиныг
хамгаална). Эзэмшигчээс бусад (хуваалцсан хэрэглэгч, флотын гишүүн) нэмж (1) өөрийн (төхөөрөмж, хэрэглэгч)-ийн цонхтой —
хязгаар бүрийн `limit − max(1, ⌊limit/3⌋)` (6 → 4, 4 → 3, 3 → 2, 2 → 1); (2) бүх эзэмшигч бус хамтдаа нэг цонхтой —
`limit − 1`. Тиймээс 2 ба түүнээс их хязгаар бүрээс эзэмшигчид дор хаяж нэг удаа үлдэнэ. 1-ийн хязгаар (1/сек, 1/2 сек,
1/мин) нь завсрын дүрэм тул нийтлэг хэвээр. Аль нэг хязгаар татгалзсан хүсэлт өмнөх хязгааруудаас авсан эрхээ буцааж
өгнө (`RateLimiter.refund`): татгалзсан хүсэлт хэний ч эрхийг идэхгүй.

### 7.5 Аудит
`command_audit` — зөвхөн нэмэх (append-only; DB trigger UPDATE/DELETE/TRUNCATE-г татгалзана). Үйл явдал: `denied` (шалтгаан = API алдааны код, команд үүсээгүй), `created`, `sent`, `publish_failed`, `acked`, `completed`, `expired`. Талбар: хэн (user, session), юу (device, command, cmd_id, ctr, kid, signer key id), хэзээ, үр дүн (status, reason), `has_location` (байршил өөрөө биш). VIN, түлхүүр, гарын үсэг, payload, байршил, утасны дугаар **бичигдэхгүй**. Командын бичлэг 90 хоног (`COMMAND_RETENTION_DAYS`), эзэмшил дуусахад устна; аудитын хадгалах хугацаа — эзэмшигчийн шийдвэр.

### 7.6 Хараахан хийгдээгүй
- ~~Төхөөрөмжийн kid хүснэгтийг (§2) `v1/dev/{id}/admin`-аар серверийн гарын үсэгтэй синк хийх мессеж — тодорхойлогдоогүй.~~ → §9 санал (`KID_SYNC`, анхдагч унтраалттай). Синк хийгдээгүй төхөөрөмж командыг `DENIED UNKNOWN_KID` гэж хариулсаар байна.
- `confirm`-ийг сервер дээр баталгаажуулах (step-up token) — одоо апп-ын тунхаглал.
- Бодит KMS адаптер, production түлхүүрийн ёслол (key ceremony), хоёр түлхүүрээр эргүүлэх — `OWNER-ACTIONS.md`.

## 8. MQTT ack/result (төхөөрөмж → сервер), v1 — `SECURITY-REVIEW` хүлээгдэж буй

> 2026-12-19: firmware (`obda_cmd_pipeline.h`, `cmd_pipeline.c`) ба backend (`apps/backend/src/commands/schema.ts`,
> `command-service.ts`) нэг форматад орсон (эзэмшигч баталсан засвар). Golden байт:
> `docs/specs/test-vectors/command-reply-v1.json` — firmware host тест гаралтаа үүнтэй байт-байтаар тулгаж, backend тест
> яг тэр байтуудыг MQTT bridge-ээр оруулдаг тул хоёр тал дахин зөрөх боломжгүй.

### 8.1 Формат
Topic: `v1/dev/{device_id}/ack`, `v1/dev/{device_id}/result`, QoS1, retain-гүй. Canonical JSON: түлхүүрүүд (`data`-ийн
доторх түлхүүрүүд ч) цагаан толгойн дарааллаар, зайгүй, ≤ 640 байт (firmware `OBDA_PIPE_JSON_MAX`; backend ≤ 2048 байт хүлээн авна).
```
ack:    {"cmd":"LOCK","cmd_id":"<uuid>","ctr":N,"status":"RECEIVED","ts":N,"v":1}
result: {"cmd":"LOCK","cmd_id":"<uuid>","ctr":N[,"data":{"<key>":<int|bool>,...}][,"reason":"<CODE>"][,"replay":true],"status":"<WORD>","ts":N,"v":1}
```
- `cmd`, `cmd_id`, `ctr` — хариулж буй **гарын үсэгтэй командын** утгууд (§4 payload). Cache-аас дахин илгээсэн result-д
  анх хариулсан командын `cmd`/`ctr` (шинэ counter-тэй ирсэн ижил `cmd_id` хэзээ ч дахин гүйцэтгэгдэхгүй).
- `status`: ack-д `RECEIVED`; result-д §3-ын үгс `OK`, `DENIED`, `PRECOND`, `UNSUPPORTED`, `BUSY`, `ERROR`.
- `ts`: төхөөрөмжийн unix секунд (0…2³²−1), цаг нь итгэмжгүй (GNSS/NITZ/серверээс синк хийгдээгүй) бол `0`. Зөвхөн
  мэдээллийн чанартай: сервер үүгээр юуг ч эрэмбэлэхгүй, хүлээн авах эсэхийг шийдэхгүй. Firmware үргэлж илгээнэ; backend-д заавал биш.
- `data`: зөвхөн `OK` ба ≥ 1 талбартай үед. 1…8 түлхүүр `[a-z0-9_]{1,32}` (давхардалгүй), утга нь ±(2⁵³−1) доторх
  бүхэл тоо эсвэл `true`/`false`. Өөр төрөл (мөр, бутархай, объект), хоосон объект, 8-аас олон түлхүүр → `schema`.
- `reason`: зөвхөн `OK` биш үед, `^[A-Z][A-Z0-9_]{0,31}$`: interlock-ийн нэр (`SPEED_NOT_ZERO` г.м.), `EXPIRED`, `REPLAY`,
  `WRONG_DEVICE`, `UNKNOWN_KID`, `REVOKED`, `ROLE`, `RATE_LIMITED`, `STORAGE`, `EXEC_FAILED`, `EXEC_BUSY`, `EXEC_UNSUPPORTED`,
  `CLOCK_UNTRUSTED` (`PRECOND`-той, §10.5).
- `replay: true`: firmware-ийн сүүлийн 64 `cmd_id`-ийн cache-аас дахин илгээсэн result (data-гүй — байршлыг flash-д
  хадгалахгүй). Backend үүнийг энгийн result шиг шалгана: эцсийн төлөвтэй командад `duplicate`.

### 8.2 `data`-ийн түлхүүрүүд → API (`CommandView.result`)
| Команд | Төхөөрөмж | API | Шалгалт |
|---|---|---|---|
| STATUS | `vbat_mv` | `batteryMv` | бүхэл, 0…60000 |
| STATUS | `locked` | `locked` | bool |
| STATUS | `engine` | `engineRunning` | bool |
| STATUS | `ignition` | `ignition` | bool |
| LOCATE | `lat_e7`, `lon_e7` | `latE7`, `lonE7` | бүхэл, ±900000000 / ±1800000000, хоёулаа байх ёстой |

Үл мэдэгдэх түлхүүр, буруу төрөл эсвэл хязгаараас гарсан утгыг хаяна (команд амжилттай хэвээр). Бусад командын data-г
хадгалахгүй. Байршлыг зөвхөн байршлын зөвшөөрөлтэй үед хадгалж, харуулна (SECURITY.md §6).

### 8.3 Хэзээ юу илгээх (firmware)
- **Ack**: гарын үсэг, device, counter, хугацаа шалгагдсан шинэ команд, counter flash-д бичигдсэн, kid мэдэгдэж байгаа ба
  цуцлагдаагүй үед, rate limit/interlock-оос **өмнө** нэг удаа. `EXPIRED`, `REPLAY`, `WRONG_DEVICE`, `UNKNOWN_KID`,
  `REVOKED`, `STORAGE`-д ack илгээхгүй (шууд result).
- **Result**: гүйцэтгэлийн үр дүн (итгэмжтэй цаггүй UNLOCK/ENGINE_START → `PRECOND`/`CLOCK_UNTRUSTED`, §10.5), эсвэл `DENIED`/`WRONG_DEVICE`, `DENIED`/`EXPIRED`, `ERROR`/`STORAGE`,
  `DENIED`/`UNKNOWN_KID`, `DENIED`/`REVOKED`, counter давтагдсан ба cache-д байхгүй бол `DENIED`/`REPLAY`.
- Хариугүй: `FORMAT`, `BAD_SIGNATURE`, `SCHEMA`, дотоод алдаа (баталгаажаагүй мессеж).

### 8.4 Шалгалт (backend)
1. `device_id`-г **зөвхөн topic-оос** (`^v1/dev/([A-Za-z0-9_-]{1,64})/(ack|result)$`), payload-аас хэзээ ч авахгүй.
2. Payload ≤ 2048 байт (`too_large`) → төхөөрөмж тутам минутад ≤ 60 хариу (`rate_limited`) → UTF-8 JSON (`malformed`) →
   zod `strictObject`, §8.1-ийн хэлбэр (илүү/дутуу түлхүүр, буруу төрөл → `schema`).
3. `(device_id, cmd_id)` команд байхгүй → `unknown_command`. Result: тухайн төхөөрөмжийн одоогийн binding биш → `unknown_command`.
4. `ctr` эсвэл `cmd` гарын үсэг зурсан утгатай таарахгүй → `mismatch` (ack, result хоёуланд), юуг ч өөрчлөхгүй.
5. Ack: `queued`/`sent` → `acked`; `expired` → `late_ack`; бусад → `duplicate`. Result: эцсийн биш (эсвэл
   `failed PUBLISH_FAILED`, `expired`) командыг §7.3-ын дагуу `succeeded`/`rejected`/`failed` болгоно; бусад → `duplicate`.
   Үр дүн бүр аудитад (`acked`, `completed`) бичигдэнэ.

### 8.5 Нээлттэй асуулт
1. `SECURITY-REVIEW`: firmware ба backend-ийн хариуны хэлбэр, ялангуяа `cmd`/`ctr` тулгалт ба `data`-ийн буулгалт.
2. Executor-ийн STATUS/LOCATE data-ийн эцсийн түлхүүрүүд (машины төлөвийн feed хийгдээгүй) — §8.2-ын хүснэгтэд нэмэх
   шинэ түлхүүрийг firmware ба backend-д зэрэг, golden файлтай хамт нэмнэ.

## 9. Санал: kid хүснэгтийн синк (admin) — `SECURITY-REVIEW` хүлээгдэж буй

> Энэ хэсэг нь **санал** (2026-12-19). §2-ын "kid хүснэгтийг зөвхөн серверийн гарын үсэгтэй MQTT мессежээр шинэчилнэ"
> гэснийг тодорхойлно. §1–§8-ын формат өөрчлөгдөөгүй (§7.6-д зөвхөн тэмдэглэл). Хэрэгжүүлэлт: `packages/protocol`
> (`kid-table.ts`), backend (`apps/backend/src/commands/kid-sync-service.ts`, `KID_SYNC=off` анхдагч), firmware
> (`firmware/components/cmd`: `obda_admin.h`, `cmd_admin.c`, pipeline). Golden: `test-vectors/kid-table-v1.json`
> (`gen/gen_vectors.py`). Хүн хянаж батлах хэрэгтэй.

### 9.1 Сонголт: бүтэн хүснэгтийг хувилбартайгаар солих
Нэмэх/хүчингүй болгох (add/revoke) үйлдлийн оронд сервер **бүтэн хүснэгтийг** хувилбарын дугаартай илгээж,
төхөөрөмж хуучнаа бүхэлд нь сольдог. Шалтгаан:
1. **Дараалалд хамааралгүй.** Төхөөрөмж хүснэгтийн N-р хувилбарыг бүтнээр нь эзэмшинэ эсвэл огт эзэмшихгүй. Unbind-ийн
   мессеж алга болж, дараа нь claim-ийн мессеж ирсэн ч claim-ийн хүснэгтэд хуучин kid `revoked` гэж бичигдсэн тул хуучин
   эзэмшигчийн kid идэвхтэй үлдэх завсрын төлөв байхгүй (add/revoke үед "revoke алдагдсан, add ирсэн" гэсэн аюул бий).
2. **Давтан илгээхэд аюулгүй (idempotent).** Ижил хувилбарыг дахин илгээвэл төхөөрөмж юу ч өөрчлөхгүй, `CURRENT` гэж
   хариулна. Алдагдсан мессеж хамаагүй — зөвхөн сүүлийнх нь чухал.
3. **Нэг тоо = admin counter.** `table_ver` нь хатуу өсөх тул тусдаа admin counter хэрэггүй; хуучин хүснэгтийг дахин
   тоглуулбал (`table_ver` ≤ одоогийнх) хэрэгжихгүй.
4. **Жижиг.** ≤ 8 мөр нэг MQTT мессежид (≤ 1024 байт) багтана.
Сул тал: өөрчлөлт бүрт бүтэн хүснэгт явна (≤ 1 KB) — асуудалгүй.

### 9.2 Мессеж (сервер → төхөөрөмж)
Topic `v1/dev/{device_id}/admin` (§4), QoS1, **retain-гүй**. Envelope нь §4-тэй яг ижил: `{"payload": {...}, "sig": "<base64url>"}`,
ижил pinned серверийн ECDSA P-256 түлхүүр (≤ 2, SECURITY §4), ижил canonical JSON (§6 тодруулга 6), ижил strict
шалгалт (§6 тодруулга 7: `r || s`, low-S). **Шинэ криптограф байхгүй.**
```json
{"device_id":"OBDA0000000001","expires_at":1765000300,"issued_at":1765000000,
 "kids":[{"epoch":2,"kid":"9c2b7","revoked":false,"role":"owner","user_id":"u_9c2b"},
         {"epoch":1,"kid":"7f3a1","revoked":true,"role":"owner","user_id":"u_7f3a"}],
 "table_ver":1765000000,"type":"kid_table","v":1}
```
| Талбар | Утга |
|---|---|
| `v` | `1` |
| `type` | `"kid_table"` (энэ мессежийн цорын ганц төрөл; дараа нь OTA г.м. өөр `type` нэмэгдэж болно) |
| `device_id` | §6.2-ын тэмдэгт; төхөөрөмжийн өөрийнхтэй тэнцүү байх ёстой |
| `table_ver` | u32, ≥ 1, төхөөрөмж тутамд хатуу өсөх |
| `issued_at`, `expires_at` | u32 unix секунд, `expires_at ≥ issued_at` |
| `kids` | 0…8 мөр (firmware `OBDA_PIPE_MAX_KIDS`), `kid` давхардахгүй |
| `mqtt_ctr_floor` | заавал биш, u32 ≥ 1 (0 үед байхгүй): серверийн өгсөн хамгийн их MQTT командын counter |
| `kids[].kid` | `[0-9a-z]{1,8}` (§6.2) |
| `kids[].user_id` | `[A-Za-z0-9_-]{1,64}` (§6.2) — §2-ын HKDF-ийн оролт |
| `kids[].epoch` | u32 — §2-ын HKDF-ийн оролт |
| `kids[].gen` | заавал биш, u32 ≥ 1 (0 үед байхгүй; `0` гэж бичвэл `SCHEMA`) — §2-ын түлхүүрийн үе, kid-ийн нэг хэсэг |
| `kids[].ctr_floor` | заавал биш, u32 ≥ 1 (0 үед байхгүй): SMS counter-ийн доод хязгаар (доорх "Counter floor") |
| `kids[].role` | `"viewer"` (STATUS, LOCATE) · `"driver"` (+ LOCK, UNLOCK, MIRROR_*) · `"owner"` (+ ENGINE_*) — firmware 1/2/3 (OWNER-ACTIONS P4-02 санал 1). Хуваалцалтын мөрүүд (`user_id = g_…`): `access-control.md §3`; флотын үүргийн ангиллын мөрүүд (`ob…` мотор асаахгүй, `oe…` мотор асаах; машин тутам ≤ 2): `access-control.md §6.2` |
| `kids[].revoked` | bool |
| `kids[].sms_to` | заавал биш, `^\+[1-9][0-9]{6,14}$` (E.164): хариу SMS-ийн дугаар. Байхгүй = энэ kid-д хариу SMS илгээхгүй |

- **Домэйн тусгаарлалт:** командын payload (§4) ба `kid_table` payload хоёулаа strict schema; командын payload-д
  `type`/`kids`/`table_ver` байхгүй, `kid_table`-д `cmd` байхгүй тул нэг төрлийн хүчинтэй гарын үсэгтэй мессежийг нөгөө
  topic-оор илгээвэл `SCHEMA` (вектор: `cross_domain`). Topic мөн ялгаатай.
- **Хэмжээ:** envelope ≤ 1024 байт (модемын `OBDA_MODEM_PAYLOAD_MAX`, firmware `OBDA_MQTT_MAX_LEN`), JSON-ий зангилаа
  ≤ 96, үүрлэлт ≤ 4. Сервер багтахгүй бол хамгийн хуучин `revoked` мөрийг хасна; идэвхтэй мөр хэзээ ч хасагдахгүй
  (идэвхтэй мөрүүд дангаараа багтахгүй бол илгээхгүй, `too_large` гэж логлоно).
- **Counter floor (2026-12-24, `SECURITY-REVIEW`).** Өмнө нь төхөөрөмжийн NVS-ийн командын хэсэг арчигдвал сервер
  хүснэгтийг дахин илгээхэд мөр бүр `last_ctr = 0`-ээс эхэлж, MQTT counter 0 болж, урьд нь барьж авсан бүх SMS/команд
  дахин хүчинтэй болдог байв. Одоо төхөөрөмж шинэ хүснэгт хэрэгжүүлэхдээ мөр бүрийн SMS counter-ийг
  `max(өөрийнх, ctr_floor)`, MQTT counter-ийг `max(өөрийнх, mqtt_ctr_floor)` болгоно (зөвхөн өсгөнө). Сервер:
  `mqtt_ctr_floor` = тухайн төхөөрөмжид өгсөн хамгийн сүүлийн командын counter (`device_command_counters`);
  `ctr_floor` = энэ kid-ийн үеийн SMS түлхүүрийг олгосон хамгийн сүүлийн `ctrFloor`-ийг илгээх мөчийн
  `unix_now − 3600` хүртэл өсгөсөн утга (`SMS_CTR_FLOOR_SLACK_SECONDS`); SMS түлхүүр олгогдоогүй ба `revoked` мөрөнд
  байхгүй. Апп SMS counter-ийг `max(last + 1, утасны unix секунд)` болгодог тул (цаг нь тодорхойгүй бол `last + 1`)
  илгээхээс нэг цагийн өмнөх SMS бүр floor-оос доош орно. Floor-ууд хувилбарт хадгалагдахгүй, илгээх бүрт (ижил
  хувилбарын дахин илгээлтэд ч) шинээр бодогдоно: хувилбартаа байгаа төхөөрөмж `CURRENT` гэж юу ч өөрчлөхгүй; NVS-ээ
  алдсан (`kver = 0`) төхөөрөмж тухайн өдрийн floor-уудтайгаар хэрэгжүүлнэ. **Үлдэх эрсдэл:** NVS арчигдахаас өмнөх
  сүүлийн 1 цагийн бага эрсдэлтэй SMS (LCK, STA г.м.) дахин хүчинтэй болж болно (UNL/EST-ийг ±300 сек `ts` хаана);
  утасны цаг 1 цагаас илүү хоцорсон бол дараагийн хүснэгтээс хойш түүний SMS `REPLAY` болж чимээгүй хаягдана.
- **K_user MQTT-ээр хэзээ ч явахгүй.** Төхөөрөмж `K_user = HKDF(K_dev, "OBDA-v1", "sms|" + user_id + "|" + epoch [+ "|" + gen])`-ийг
  өөрт байгаа `K_dev`-ээс (§2) өөрөө гаргана — `user_id`, `epoch` ирмэгц SMS kid ажиллана. Апп K_user-ийг хэрхэн авах нь
  тусдаа асуулт (OWNER-ACTIONS §5 "K_user олгох урсгал").

### 9.3 Төхөөрөмжийн шалгалт ба хэрэгжүүлэлт
Дараалал (командын §4-тэй ижил загвар):
1. `FORMAT` — JSON биш, envelope 2 түлхүүртэй биш, `sig` 64 байт биш, canonical домэйноос гадуур, хязгаараас хэтэрсэн.
2. `BAD_SIGNATURE` — pinned түлхүүр бүрээр strict P-256 амжилтгүй.
3. `SCHEMA` — §9.2-ын хэлбэр биш (илүү/дутуу талбар, 8-аас олон мөр, давхардсан kid, `table_ver = 0`, үл мэдэгдэх role г.м.).
4. `WRONG_DEVICE` — `device_id` өөр.
5. Хувилбар: `table_ver < cur_ver` → `STALE`; `table_ver = cur_ver` → `CURRENT` (юу ч өөрчлөхгүй, дахин ack).
6. `EXPIRED` — `now > expires_at`, `now` нь §10.4-ийнх (итгэмжтэй цаг эсвэл гарын үсэгтэй floor-оос гаргасан доод хязгаар).
   Аль аль нь байхгүй бол алгасна (хувилбар хамгаална). `issued_at` нь floor-ыг өсгөнө (§10.1).
7. Хэрэгжүүлэхийн өмнөх шалгалт: хадгалсан хүснэгтэд `revoked` байсан kid шинэд `revoked: false` → `UNREVOKE`
   (хүчингүй болголт буцаагдахгүй); ижил kid өөр `user_id`/`epoch`/`gen`-тэй → `KID_CHANGED` (kid нь тэдгээрээс гардаг тул
   серверийн алдаа). Аль алинд нь хүснэгт өөрчлөгдөхгүй.
8. Хэрэгжүүлэх: шинэ хүснэгт = мессежийн мөрүүд яг тэр чигээрээ. Ижил kid-ийн SMS `last_ctr` ба rate limit-ийн цонх
   хадгалагдана; шинэ kid `last_ctr = 0`; дараа нь мөр бүрийн `last_ctr = max(last_ctr, ctr_floor)`, MQTT counter
   `max(mqtt_last_ctr, mqtt_ctr_floor)` (MQTT floor-ыг хадгалж чадаагүй бол RAM-д өссөн хэвээр, §10.7-ийн RTC
   тэмдэглэгээтэй; хүснэгт хэрэгжинэ). Хүснэгтэд байхгүй kid устана (дараа нь `UNKNOWN_KID`). `sms_to` мессежээс
   (байхгүй = хоосон). MAC түгжээ kid-д биш, илгээгчийн дугаарт (SECURITY.md §3) тул хүснэгттэй хамааралгүй.
9. NVS: эхлээд `kids` blob, дараа нь `kver` (u32) — хоёулаа commit-той. Хооронд нь тэжээл тасарвал зөвхөн ижил
   хувилбар дахин хэрэгжинэ (аюулгүй); эсрэг дараалал (эхлээд `kver`) хуучин хүснэгтийг шинэ дугаартай үлдээх тул
   хориотой. `kver` байхгүй = 0 (одоо байгаа төхөөрөмж). Store-ийн хувилбар 3 (2026-12-24: мөрөнд `gen`, `lock_pending`
   хасагдсан): хувилбар 2-ын `kids` blob-ийг ачаалахдаа `gen = 0`-ээр хөрвүүлж, дараагийн хадгалалт бүгдийг хувилбар
   3-аар бичнэ — NVS арчих шаардлагагүй.
   Хадгалж чадаагүй бол ack `REJECTED`/`STORAGE`, RAM нь flash-д байгаатай яг ижил үлдэнэ: `kids` бичигдээгүй бол хуучин
   хүснэгт ба хувилбар; `kids` бичигдээд `kver` бичигдээгүй бол шинэ мөрүүд ба хуучин хувилбар (зөвхөн ижил хувилбар
   дахин хэрэгжинэ).
10. Firmware: `obda_pipe_handle_mqtt` нь `v1/dev/{id}/admin`-ийг `obda_admin_verify`-аар шалгаж (pipeline-ийн Kconfig
    `CONFIG_OBDA_CMD_PIPELINE`, анхдагч унтраалттай), outcome `OBDA_PIPE_ADMIN` (+ `admin_ack`, `admin_reason`) буцаана.
    Модемыг асаагч (provisioning, P3-06) `cmd` ба `admin` хоёр topic-д subscribe хийх ёстой. Admin мессеж команд
    гүйцэтгэхгүй, executor-ийг дуудахгүй.
1–3 (баталгаажаагүй мессеж)-д ack илгээхгүй (командын §8.3-тай ижил). Бусад бүхэнд ack.

### 9.4 Ack (төхөөрөмж → сервер)
Topic `v1/dev/{device_id}/admin_ack` — **шинэ topic**, QoS1, retain-гүй (EMQX ACL: төхөөрөмж publish, bridge
`$share/obda/v1/dev/+/admin_ack`-д subscribe — `deploy/emqx/acl.example.conf`). Canonical JSON, ≤ 256 байт:
```
{"cur_ver":N[,"reason":"<CODE>"],"status":"<STATUS>","table_ver":N,"ts":N,"type":"kid_table","v":1}
```
- `table_ver` — хариулж буй мессежийн хувилбар; `cur_ver` — боловсруулсны дараах төхөөрөмжийн хувилбар.
- `status`: `APPLIED` (шинээр хадгалсан), `CURRENT` (ижил хувилбар аль хэдийн байсан), `STALE` (хуучин), `REJECTED`.
- `reason` зөвхөн `REJECTED`-д: `WRONG_DEVICE`, `EXPIRED`, `UNREVOKE`, `KID_CHANGED`, `STORAGE`.
- `ts` — §8.1-тэй ижил (итгэмжгүй цаг = 0, зөвхөн мэдээллийн).
Golden байт: `kid-table-v1.json` → `acks`.

### 9.5 Сервер
- **Агуулга** нь төхөөрөмжийн бичлэг + сүүлд илгээсэн хүснэгтээс: одоогийн binding → идэвхтэй мөр (`kid` = §7.2 алхам 4,
  `user_id`, `epoch = key_epoch`, `gen` > 0 бол `gen`, SMS түлхүүр олгосон бол `ctr_floor`, `role = "owner"`; хуваалцах
  эрх одоогоор байхгүй); өмнөх хүснэгтийн бусад мөр → `revoked: true` (`gen` хэвээр, `ctr_floor`-гүй), шинэ нь эхэнд;
  нийт ≤ 8 (идэвхтэй нь эхэнд). Хэмжээг floor-уудын хамгийн өргөн утгаар (u32 max) тооцно.
- **Өдөөгч:** claim; unbind/шилжүүлэлт (epoch +1 → хуучин kid `revoked`, шинэ эзэмшигчийнх дараагийн хувилбарт хуучныг
  `revoked` хэвээр нь агуулна); бүртгэл устгах (төхөөрөмж бүрийн unbind); role өөрчлөх (хуваалцах эрх нэмэгдэхэд);
  төхөөрөмж "харагдах" (telemetry/event хүлээн авсан) — `KID_SYNC_RESEND_SECONDS` тутамд нэгээс илүүгүй тулгалт;
  командын result `UNKNOWN_KID` — төхөөрөмж хүснэгтээ алдсан байж болзошгүй тул дахин илгээнэ; SMS түлхүүр олгох
  (`sms_key_issued`, шинэ `ctr_floor`) ба "утас алдагдсан" (`sms_key_lost`, `gen` +1).
- **Хувилбар:** `table_ver = max(last + 1, unix_now, device cur_ver + 1)` (§7.2-ын `ctr`-тэй адил: хадгалсан утга алдагдсан ч
  буурахгүй). Ижил дугаарыг өөр агуулгаар хэзээ ч ашиглахгүй.
- **Илгээх:** хүснэгт → zod → `CommandSigner.signKidTable` (командын түлхүүр) → аудит `sent` → QoS1 publish (алдаа →
  `publish_failed`, дараагийн тулгалтаар дахин). Ack ирээгүй ба `KID_SYNC_RESEND_SECONDS` (60) өнгөрсөн бол ижил
  хувилбар ба мөрүүдийг шинэ `issued_at`/`expires_at`-аар дахин гарын үсэг зурж илгээнэ. Хугацаа `KID_SYNC_TTL_SECONDS` (300).
- **Retain хийхгүй:** retain хийсэн хүснэгт брокерт хугацаагүй үлдэж, `expires_at` өнгөрсний дараа итгэмжтэй цагтай
  төхөөрөмжид `EXPIRED` болно; `admin` topic-ийг цаашид өөр төрлийн мессеж хуваалцана. Оронд нь "харагдах" үед дахин илгээнэ.
- **Ack:** device id зөвхөн topic-оос; ≤ 256 байт; төхөөрөмж тутам ≤ 60/мин; strict zod. `APPLIED`/`CURRENT`/`STALE` ба
  `cur_ver = table_ver(сервер)` → `acked`; `cur_ver > сервер` → шинэ хувилбар `cur_ver + 1`-ээс (`resync`); хуучин хувилбарын
  ack → `stale_ack`; `REJECTED` → аудит, дараагийн тулгалтаар дахин.
- **Аудит** (`KidSyncAuditStore`, зөвхөн нэмэх): `sent`, `publish_failed`, `acked`, `rejected`, `resync`, `too_large` —
  төхөөрөмж, хувилбар, идэвхтэй/хүчингүй мөрийн тоо, өдөөгч, шалтгаан, `signerKeyId`. `user_id`, `sms_to`, гарын үсэг, payload
  бичигдэхгүй.
- **Тохиргоо:** `KID_SYNC=off` (анхдагч) | `on`. `on` нь `COMMAND_SIGNER ≠ none` ба `MQTT_BRIDGE=mqtt` шаардана, үгүй бол
  эхлэхээс татгалзана. Төлөвийн store одоогоор зөвхөн санах ойд (`KidSyncStore` порт) — нэг instance; PostgreSQL адаптер дараа.

### 9.6 Алдааны горим
| Тохиолдол | Үр дүн |
|---|---|
| Мессеж алдагдсан / төхөөрөмж offline | Ack-гүй; төхөөрөмж дахин "харагдахад" (≥ 60 сек) шинэ хугацаатайгаар дахин илгээнэ |
| Ack алдагдсан | Дахин илгээхэд `CURRENT` → acked |
| Хуучин хүснэгт дахин тоглуулсан | `STALE`, юу ч өөрчлөгдөхгүй |
| Хадгалсан `kver`-ээс хойш тэжээл тасарсан | 9.3-ын 9: зөвхөн ижил хувилбар дахин |
| Төхөөрөмжийн NVS арчигдсан | Хүснэгт хоосон, `kver = 0`; командын `UNKNOWN_KID` result → сервер дахин илгээнэ |
| Сервер дахин эхэлсэн (санах ойн store) | Төлөв алдагдана; дараагийн тулгалт шинэ хувилбар (`unix_now`) илгээнэ; хүчингүй мөрийн жагсаалт алдагдсан ч тэдгээр kid хүснэгтэд байхгүй = мөн татгалзана |
| Төхөөрөмжийн цаг итгэмжгүй | Гарын үсэгтэй floor-оос гаргасан доод хязгаараар хугацааг шалгана (§10.4); floor ч байхгүй бол алгасна, хувилбар replay-аас хамгаална |
| Хоёр backend instance | Санах ойн store instance тутамд тул **нэг instance** (PostgreSQL store хүртэл) |

### 9.7 Аюулгүй байдлын тэмдэглэл
- Хуучин хүснэгтийг дахин тоглуулах → `STALE`; ижил хувилбар → `CURRENT` (өөрчлөлтгүй). Вектороор шалгасан.
- Unbind нь шинэ эзэмшигчийн kid-ээс **өмнө** хуучныг хүчингүй болгоно: хоёулаа нэг хүснэгтэд, төхөөрөмж нэг дор хэрэгжүүлнэ;
  unbind-ийн мессеж алдагдсан ч claim-ийн хүснэгт хуучныг `revoked` гэж агуулна.
- Хүчингүй болголт буцахгүй (`UNREVOKE`). Kid дахин ашиглагдахгүй (epoch зөвхөн өсөх, kid = HMAC(device, user, epoch)).
  Хүснэгтээс хасагдсан kid-ийг төхөөрөмж санахгүй (≤ 8 мөр) — серверийн kid дахин ашиглахгүй байх баталгаанд тулгуурлана.
- Admin мессеж команд гүйцэтгэхгүй; CAN/UDS-тэй ямар ч холбоогүй (CLAUDE.md дүрэм 2).
- Командын түлхүүр алдагдвал халдагч kid хүснэгтийг ч бичих боломжтой (тэр түлхүүрээр команд аль хэдийн зурж болно) —
  тусдаа admin түлхүүр шаардлагатай эсэх нь эзэмшигчийн шийдвэр (OWNER-ACTIONS).
- Лог: firmware зөвхөн үр дүнгийн нэр; backend зөвхөн device id, хувилбар, тоо. `user_id`, `sms_to` хэзээ ч логд үгүй.

### 9.8 Нээлттэй асуулт
1. `SECURITY-REVIEW` — 9.1–9.7, `kid-table-v1.json`, firmware/backend хэрэгжүүлэлт.
2. Тусдаа admin түлхүүр (pinned слот) хэрэгтэй юу, эсвэл командын түлхүүр (KMS, зөвхөн command service) хангалттай юу.
3. `sms_to`-ийн эх үүсвэр: backend утасны дугаарыг ил хадгалдаггүй (зөвхөн HMAC) тул одоо илгээхгүй — хариу SMS-ийн
   дугаарыг апп бүртгүүлэх урсгал (P4-05) ба төхөөрөмжийн flash-д хувийн мэдээлэл хадгалах зөвшөөрөл.
4. PostgreSQL store ба олон instance; аудитын хадгалах хугацаа (командын аудиттай хамт).
5. Модем provisioning-той асахад төхөөрөмж өөрөө (reconnect үед) `cur_ver`-ээ мэдээлэх эсэх.
6. ~~Нэг kid-ийг (алдсан утас) epoch-гүйгээр хүчингүй болгох — одоо epoch +1 нь бүх kid-ийг сольдог.~~ → §2 `gen`
   (2026-12-24).

## 10. Төхөөрөмжийн цаг ба командын хугацаа — `SECURITY-REVIEW` (2026-12-23, эзэмшигч баталсан засвар)

> Өмнө нь firmware-д итгэмжтэй цаг огт ирдэггүй байсан (`obda_cmd_service_set_wall_time`-ийг хэн ч дууддаггүй), тиймээс
> MQTT-ийн `expires_at`, SMS-ийн ±300 сек, kid хүснэгтийн хугацаа хэзээ ч шалгагддаггүй байв: саатсан SMS UNL эсвэл
> барьж байгаад илгээсэн гарын үсэгтэй команд хэзээ ирсэн ч гүйцэтгэгдэх боломжтой байсан. Хэрэгжүүлэлт:
> `firmware/components/cmd` (`obda_cmd_clock.h`, `cmd_clock.c`, `cmd_pipeline.c`, `cmd_sms.c`, `cmd_service_idf.c`),
> `firmware/components/gnss` (`obda_nmea_rmc_time`), `packages/protocol` (`sms.ts`), `apps/mobile` (`remote/sms.ts`).

1. **Гарын үсэгтэй цагийн доод хязгаар (floor).** Гарын үсэг, schema, `device_id` шалгалтыг давсан мессежийн
   `issued_at`-ийн хамгийн их утгыг төхөөрөмж NVS-д хадгална (`tfloor`, u32; байхгүй = 0, store-ийн хувилбар өөрчлөхгүй):
   MQTT команд (`OK`, `EXPIRED`, `REPLAY`) ба kid хүснэгт (`OK`, `CURRENT`, `STALE`, `EXPIRED`). MQTT-д шинэ
   counter-той нэг commit-оор, kid хүснэгтэд тусдаа commit-оор (хүснэгтээс өмнө) бичнэ. Хадгалж чадаагүй бол RAM-д өссөн
   хэвээр үлдэнэ (зөвхөн хатуурна). **Гарын үсэггүй эх үүсвэр (SMS-ийн `ts`, GNSS, NITZ) floor-ыг хэзээ ч хөдөлгөхгүй.**
   Итгэмжтэй цагтай үед `issued_at > now + 300` бол floor хөдөлгөхгүй (серверийн цаг урагшаа алдаатай бол бүх командыг
   удаан хугацаагаар хаахаас сэргийлнэ); мессеж өөрөө ердийнхөөрөө шалгагдана.
2. **Доод хязгаар `lb`.** RAM-д anchor = (утга, түүнийг тавьсан monotonic ms) хадгална: асахад (хадгалсан floor, асах
   үеийн ms); дээрх мессежийн `issued_at` одоогийн `lb`-ээс их бол (`issued_at`, одоо). `lb = anchor + e − ⌊e/50⌋`,
   `e` = anchor-оос хойш өнгөрсөн секунд (RTC цаг 2% хүртэл түргэн явж болохыг тооцож бууруулсан); floor = 0 бол
   `lb = 0` (мэдээлэл байхгүй). Бодит цаг ≥ `lb` үргэлж (сервер `issued_at`-ийг илгээхээс өмнө тавьдаг).
3. **Итгэмжтэй цаг.** Одоогоор зөвхөн GNSS: RMC, checksum зөв, статус `A`, NMEA 2.3+ горим `A` эсвэл `D` (талбар
   байхгүй бол статус `A` хангалттай), цаг ба огноо бүтэн (`hhmmss[.ss]`, `ddmmyy` → 2000–2099 он). Горим `E`
   (тооцоолсон), `M`, `S`, `N` эсвэл статус `V` → цаг өгөхгүй. Төхөөрөмж (`obda_clock_set`) дараахыг хүлээн авахгүй:
   2025-01-01-ээс өмнөх цаг; `lb`-ээс 60 сек-ээс илүү хоцорсон цаг; итгэмжтэй цагийг 60 сек + сүүлд тавьснаас хойш
   өнгөрсөн хугацааны 2%-иас илүү ухраах цаг. Pipeline өөрөө ч `lb`-ээс 60 сек-ээс илүү хоцорсон цагийг итгэмжгүй гэж
   үзнэ. Итгэмжтэй цаг зөвхөн RAM-д (cold boot ба restart-д алдагдана). NITZ (`+CTZV`, `*PSUTTZ`) холбогдоогүй —
   `OWNER-ACTIONS.md`. Серверийн цаг зөвхөн floor-оор (гарын үсэгтэй) ирнэ.
4. **Хугацаа (MQTT команд, kid хүснэгт).** `now > expires_at` → `EXPIRED`. `now` = итгэмжтэй цагтай бол
   `max(цаг, lb)`, эс бөгөөс `lb`; `lb = 0` ба итгэмжтэй цаггүй бол шалгахгүй. `lb` нь зөвхөн **татгалзахад** хэрэглэгдэнэ,
   "итгэмжтэй цаг" биш (5-ыг хангахгүй). Иймд floor өссөний дараа хуучин гарын үсэгтэй команд (жишээ нь барьж байгаад
   илгээсэн) GNSS-гүй байсан ч `EXPIRED` болно. Хариуны `ts` (§8.1, §9.4) = итгэмжтэй цагтай бол `now`, эс бөгөөс 0.
5. **Эрсдэл өндөр команд (UNLOCK, ENGINE_START), MQTT ба SMS.** Итгэмжтэй цаггүй бол `PRECOND` / `CLOCK_UNTRUSTED`:
   role шалгалтын дараа, interlock-оос өмнө; rate limit-д тооцогдоно; MQTT-д ack илгээгдсэн байна (§8.3). STATUS, LOCATE,
   LOCK, MIRROR_*, ENGINE_STOP итгэмжтэй цаггүй ч явна (4-ийн шалгалт хэвээр).
6. **SMS.** UNL, EST: `ts = 0` → `EXPIRED` (цаг итгэмжтэй эсэхээс үл хамааран; counter commit хийгдэж, `DENIED.EXPIRED`
   хариу); итгэмжтэй цагтай бол `|now − ts| ≤ 300`; цаг итгэмжгүй бол 5 (`PRECOND.CLOCK_UNTRUSTED`). Бусад SMS команд
   хуучнаараа (итгэмжтэй цаг ба `ts ≠ 0` үед л ±300 сек). SMS-ийн `ts` floor-д нөлөөлөхгүй. `@obda/protocol` `encodeSms`
   UNL/EST-д `ts = 0`-ийг `RangeError`-оор татгалзаж, `verifySms` ч `EXPIRED` өгнө; апп утасны цаг тодорхойгүй
   (< 2024-01-01) үед UNL SMS бэлдэхгүй (`clock_unknown`; EST-ийг SMS-ээр илгээдэггүй).
7. **Counter хадгалж чадаагүй (`ERROR`/`STORAGE`).** RAM дахь counter өссөн хэвээр (энэ сесст дахин хүргэлт `REPLAY`)
   ба хадгалагдаагүй утгыг RTC санах ойд (`obda_pipe_volatile_t`: MQTT counter, kid тутмын SMS counter) тэмдэглэнэ.
   RTC хадгалагдсан дахин асалтад (deep sleep, software reset, watchdog, panic) init энэ утга NVS-ийнхээс их бол RAM-д
   сэргээж, дахин хадгалахыг оролдоно, тиймээс сервер `failed STORAGE` гэж бүртгэсэн командыг дахин хүргэвэл `REPLAY`
   болж гүйцэтгэгдэхгүй. Тухайн хэсгийн дараагийн амжилттай хадгалалт тэмдэглэгээг арилгана. **Үлдэх эрсдэл:** тэжээл
   бүрэн тасарсан (cold boot — RTC алдагдана) бөгөөд тэр хооронд ямар ч хадгалалт амжилтгүй байсан үед л. Тэр үед
   UNLOCK/ENGINE_START итгэмжтэй цаг шаардах тул 30 сек-ийн хугацаа нь өнгөрсөн команд `EXPIRED` болно; бага эрсдэлтэй
   команд (LOCK г.м.) дахин гүйцэтгэгдэж болно. Flash бичигдэхгүй байгаа үед өөр найдвартай газар байхгүй.
8. **Нээлттэй асуулт.** NITZ-ийг итгэмжтэй цагт тооцох эсэх (сүлжээ/хуурамч суурь станцаас ирэх, гарын үсэггүй);
   серверээс гарын үсэгтэй тусдаа цагийн мессеж (`type: "time"`) хэрэгтэй эсэх (GNSS-гүй газар доорх гаражид UNLOCK
   ажиллахгүй); 60 сек slack ба 2% drift-ийн утга (bench дээр RTC-ийн бодит зөрүүг хэмжих).
