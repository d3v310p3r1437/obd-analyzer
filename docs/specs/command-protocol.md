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
K_user  = HKDF-SHA256(ikm = K_dev, salt = "OBDA-v1", info = "sms|" + user_id + "|" + epoch, L = 32)
kid     = богино ID (≤ 8 тэмдэгт [0-9a-z]), сервер оноож төхөөрөмжид (user_id, epoch, role)-г синк хийнэ
```
Төхөөрөмж `kid → (user_id, epoch, role, last_ctr, revoked)` хүснэгтийг NVS-д хадгална. Энэ хүснэгтийг зөвхөн серверийн гарын үсэгтэй MQTT мессежээр шинэчилнэ.

## 3. SMS формат (GSM-7, ≤ 160 тэмдэгт)
```
<ver>.<cmd>.<kid>.<ctr>.<ts>.<mac>
ver = "1"
cmd = STA|GPS|LCK|UNL|MFD|MUF|EST|ESP
ctr = аравтын бүхэл тоо, kid тус бүрд хатуу өсөх
ts  = unix секунд (апп-ын цаг); 0 = тодорхойгүй
mac = base64url( HMAC-SHA256(K_user, "OBDA-SMS|" + device_id + "|" + body)[0:16] ), padding-гүй (22 тэмдэгт)
body = "<ver>.<cmd>.<kid>.<ctr>.<ts>"
```
**Төхөөрөмжийн шалгах дараалал** (тогтмол хугацаат харьцуулалт ашиглана):
1. Формат parse хийх → алдаатай бол чимээгүй хаяна (хариу өгөхгүй).
2. `kid` бүртгэлтэй, хүчингүй болоогүй эсэх.
3. MAC шалгах.
4. `ctr > last_ctr` эсэх → `last_ctr`-ийг шинэчилж NVS-д commit хийх (гүйцэтгэхээс өмнө).
5. Төхөөрөмжийн цаг найдвартай бөгөөд `ts ≠ 0` бол `|now − ts| ≤ 300` эсэх.
6. Эрх (role) болон interlock шалгах → гүйцэтгэх.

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
v1/dev/{device_id}/event      device → server   QoS1  (alert, last-gasp)
v1/dev/{device_id}/admin      server → device   QoS1  (kid sync, revoke, ota)
```
Командын payload (CBOR эсвэл JSON; v1 = JSON, canonical: түлхүүрүүд цагаан толгойн дарааллаар, зай авахгүй):
```json
{"cmd":"LOCK","cmd_id":"<uuid>","ctr":1024,"device_id":"OBDA0000000001",
 "expires_at":1727600030,"issued_at":1727600000,"kid":"7f3a1","params":{},"v":1}
```
Гарын үсэг: `sig = ECDSA-P256-SHA256(server_sk, canonical_json)`, `r || s` (64 байт, `s ≤ n/2`) → `{"payload": <above>, "sig": "<base64url>"}`. Дэлгэрэнгүй: §6 дүгнэлт 7, 10.
Төхөөрөмж: гарын үсэг → device_id → server counter → хугацаа → interlock гэсэн дарааллаар шалгана.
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
4. `kid` = HMAC(серверийн түлхүүр, device_id | user_id | key_epoch)-ийн эхний 40 бит, 8 тэмдэгт `[0-9a-v]` (§2-ын `[0-9a-z]{1,8}` дотор). Нэг эзэмшлийн хугацаанд тогтмол, unbind/шилжүүлэлтэд (epoch +1) өөрчлөгдөнө.
5. `CommandSigner` порт (KMS) §4-ийн дагуу гарын үсэг зурна (`@obda/protocol` `signCommand`-той byte-ээр ижил байх ёстой) → бичлэг + аудит → `v1/dev/{device_id}/cmd` руу QoS1, retain-гүй publish (offline үед дараалалд тавихгүй).

### 7.3 Төхөөрөмжийн хариу (MQTT bridge, `$share/obda/v1/dev/+/{ack,result}`)
Firmware pipeline-ийн (`firmware/components/cmd`, `obda_cmd_pipeline.h`) формат, canonical JSON:
```
ack:    {"cmd_id":"<uuid>","ctr":N,"status":"RECEIVED","v":1}
result: {"cmd":"LOCK","cmd_id":"<uuid>","ctr":N[,"data":"..."][,"reason":"CODE"][,"replay":true],"status":"OK","v":1}
```
- device_id-г **зөвхөн topic-оос** авна (EMQX ACL сертификаттай холбоно); тухайн төхөөрөмжийн одоогийн эзэмшлийн команд л шинэчлэгдэнэ. `ctr`, `cmd` нь гарын үсэг зурсан утгатай таарахгүй бол хаяна.
- `status` (§3-ын үгс): `OK` → `succeeded`; `DENIED`/`PRECOND`/`UNSUPPORTED`/`BUSY` → `rejected`; `ERROR` → `failed`. `reason` байхгүй бол статусын үг шалтгаан болно.
- `data` (`[0-9A-Za-z.,:+_-]{1,40}`, §3-ын SMS data-тай ижил): STATUS `v12.6,L1,E0[,I1]`, LOCATE `47.9184,106.9177` (градус). Үл мэдэгдэх хэсгийг үл тооно.
- Хугацаа нь дууссан (`expired`) командад хожуу ирсэн ack-ийг авахгүй, харин result-ийг авна (төхөөрөмж гүйцэтгэсэн/татгалзсан нь үнэн). Давтан хариу (QoS1, `replay`) юуг ч өөрчлөхгүй. Нэг төхөөрөмжөөс минутад ≤ 60 хариу, ≤ 2 KiB.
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

### 7.5 Аудит
`command_audit` — зөвхөн нэмэх (append-only; DB trigger UPDATE/DELETE/TRUNCATE-г татгалзана). Үйл явдал: `denied` (шалтгаан = API алдааны код, команд үүсээгүй), `created`, `sent`, `publish_failed`, `acked`, `completed`, `expired`. Талбар: хэн (user, session), юу (device, command, cmd_id, ctr, kid, signer key id), хэзээ, үр дүн (status, reason), `has_location` (байршил өөрөө биш). VIN, түлхүүр, гарын үсэг, payload, байршил, утасны дугаар **бичигдэхгүй**. Командын бичлэг 90 хоног (`COMMAND_RETENTION_DAYS`), эзэмшил дуусахад устна; аудитын хадгалах хугацаа — эзэмшигчийн шийдвэр.

### 7.6 Хараахан хийгдээгүй
- Төхөөрөмжийн kid хүснэгтийг (§2) `v1/dev/{id}/admin`-аар серверийн гарын үсэгтэй синк хийх мессеж — тодорхойлогдоогүй. Түүнгүйгээр firmware командыг `DENIED UNKNOWN_KID` гэж хариулна.
- `confirm`-ийг сервер дээр баталгаажуулах (step-up token) — одоо апп-ын тунхаглал.
- Бодит KMS адаптер, production түлхүүрийн ёслол (key ceremony), хоёр түлхүүрээр эргүүлэх — `OWNER-ACTIONS.md`.

## 8. MQTT ack/result — одоогийн хэрэгжүүлэлтийн баримт (2026-12-19, `SECURITY-REVIEW` хүлээгдэж буй)

> **Тэмдэглэл.** Энэ хэсэг шинэ шаардлага биш: merge хийгдсэн backend (P4-01, `apps/backend/src/commands/schema.ts`,
> `command-service.ts`, `telemetry/mqtt-bridge.ts`) болон firmware pipeline (P4-02,
> `firmware/components/cmd/include/obda_cmd_pipeline.h`, `src/cmd_pipeline.c`) **яг одоо юу хийдгийг** бичсэн.
> Хоёр тал зөрж байгаа (§8.3) — аль нь зөв болохыг эзэмшигч/хяналт шийднэ; энэ баримт кодыг өөрчлөөгүй.

### 8.1 Backend (хүлээн авагч)
Topic: `v1/dev/{device_id}/ack`, `v1/dev/{device_id}/result` (QoS1), `$share/obda/...`-аар захиална. `device_id`-г
зөвхөн topic-оос авна (`^v1/dev/([A-Za-z0-9_-]{1,64})/(ack|result)$`), payload-аас хэзээ ч авахгүй.

Урьдчилсан шалгалт (ack, result хоёуланд): payload ≤ 2048 байт (`too_large`) → төхөөрөмж тутам минутад ≤ 60
хариу, тогтмол цонх (`rate_limited`) → UTF-8 JSON (`malformed`) → zod `strictObject` (илүү/дутуу түлхүүр бол `schema`).

```
ack:    {"cmd_id":"<uuid>","ctr":N,"status":"RECEIVED","v":1}
result: {"cmd":"<CODE>","cmd_id":"<uuid>","ctr":N[,"data":"<text>"][,"reason":"<CODE>"][,"replay":<bool>],"status":"<WORD>","v":1}
```
- `ctr`: 0…2³²−1 бүхэл тоо. `cmd`: §1-ийн 8 командын нэг. `status`: `OK`, `DENIED`, `PRECOND`, `UNSUPPORTED`, `BUSY`, `ERROR`.
- `data`: мөр, `[0-9A-Za-z.,:+_-]{1,40}` (§3-ын SMS data). Зөвхөн `OK` үед задлана: STATUS `v12.6,L1,E0[,I1]` →
  `batteryMv`, `locked`, `engineRunning`, `ignition`; LOCATE `47.9184,106.9177` → `latE7`, `lonE7` (байршлыг
  зөвхөн байршлын зөвшөөрөлтэй үед хадгална). Задрахгүй data-г үл тооно (команд амжилттай хэвээр).
- `reason`: `^[A-Z][A-Z0-9_]{0,31}$`; байхгүй бөгөөд `status` нь `OK` биш бол `status`-ын үг шалтгаан болно.
- `replay`: зөвшөөрнө, гэхдээ ашиглахгүй (давтан result нь эцсийн төлөвтэй командад `duplicate` болно).
- **Ack**: `(device_id, cmd_id)` команд байхгүй → `unknown_command`; `ctr` хадгалсантай таарахгүй → `mismatch`;
  `queued`/`sent` → `acked`; `expired` → `late_ack` (өөрчлөхгүй); бусад → `duplicate`.
- **Result**: тухайн төхөөрөмжийн *одоогийн* binding нь командын binding биш → `unknown_command`; `ctr` эсвэл `cmd`
  таарахгүй → `mismatch`; эцсийн биш (эсвэл `failed PUBLISH_FAILED`, мөн `expired`) командыг `OK` → `succeeded`,
  `DENIED`/`PRECOND`/`UNSUPPORTED`/`BUSY` → `rejected`, `ERROR` → `failed` болгож `completed_at` (ack ирээгүй бол
  `acked_at`-г мөн) тавина; бусад → `duplicate`. Үр дүн бүр аудитад (`acked`, `completed`) бичигдэнэ.

### 8.2 Firmware (илгээгч)
Түлхүүрүүд цагаан толгойн дарааллаар, зайгүй, ≤ 640 байт, QoS1. `ts` = төхөөрөмжийн unix секунд, цаг нь
итгэмжгүй (GNSS/NITZ/серверээс синк хийгдээгүй) бол `0`.
```
ack:    {"cmd_id":"<uuid>","ts":N,"v":1}
result: {"cmd_id":"<uuid>"[,"data":{"<key>":<int|bool>,...}][,"reason":"<CODE>"],"status":"<WORD>","ts":N,"v":1}
```
- **Ack**: зөвхөн гарын үсэг, device, counter, хугацаа шалгагдсан шинэ команд, counter flash-д бичигдсэн, kid
  мэдэгдэж байгаа ба цуцлагдаагүй үед, rate limit/interlock-оос **өмнө** нэг удаа. `EXPIRED`, `REPLAY`,
  `WRONG_DEVICE`, `UNKNOWN_KID`, `REVOKED`, `STORAGE`-д ack илгээхгүй (шууд result).
- **Result**: `status` — §3-ын үгс. `data` — зөвхөн `OK` ба ≥ 1 талбартай үед, ≤ 8 талбар, түлхүүр
  `[a-z0-9_]{1,32}` (давхардалгүй), утга нь ±(2⁵³−1) доторх бүхэл тоо эсвэл bool (жишээ түлхүүр header-т:
  `vbat_mv`, `locked`, `engine`, `lat_e7`, `lon_e7`; executor-ийн эцсийн нэрс хараахан тогтоогдоогүй). `reason` —
  зөвхөн `OK` биш ба код хоосон биш үед: interlock-ийн нэр (`SPEED_NOT_ZERO` г.м.), `EXPIRED`, `REPLAY`,
  `WRONG_DEVICE`, `UNKNOWN_KID`, `REVOKED`, `ROLE`, `RATE_LIMITED`, `STORAGE`, `EXEC_FAILED`, `EXEC_BUSY`,
  `EXEC_UNSUPPORTED`.
- Хариугүй: `FORMAT`, `BAD_SIGNATURE`, `SCHEMA`, дотоод алдаа (баталгаажаагүй мессеж).
- Давхардал: `cmd_id` нь сүүлийн 64-ийн cache-д байвал хадгалсан `status`/`reason`-ийг **data-гүй** дахин
  илгээнэ (`replay` тэмдэггүй); counter давтагдсан ба cache-д байхгүй бол `DENIED`/`REPLAY`.
- Бусад тохиолдол: `DENIED`/`WRONG_DEVICE`, `DENIED`/`EXPIRED`, `ERROR`/`STORAGE`, `DENIED`/`UNKNOWN_KID`,
  `DENIED`/`REVOKED`, эсвэл гүйцэтгэлийн үр дүн.

### 8.3 Зөрүү — нээлттэй асуулт (кодыг өөрчлөөгүй)
1. **Ack-ийн хэлбэр.** Backend `ctr` ба `"status":"RECEIVED"`-г шаардаж, бусад түлхүүрийг татгалзана; firmware
   `ts` илгээж, `ctr`/`status` илгээдэггүй → одоогийн firmware-ийн ack бүр backend дээр `schema` болж хаягдана,
   result нь ч мөн хаягддаг (2-р зүйл) тул команд `sent` хэвээр үлдэж `expired NO_ACK` болно.
2. **Result-ийн `cmd`, `ctr`.** Backend шаарддаг (гарын үсэг зурсан утгатай тулгах, `mismatch`); firmware
   илгээдэггүй → бүх result `schema` болж хаягдана. Firmware-д нэмэх үү (тулгалт хэвээр), эсвэл backend зөвхөн
   `cmd_id` + topic-ийн device id-д найдах уу — аюулгүй байдлын шийдвэр.
3. **`ts` талбар.** Firmware илгээдэг; backend-ийн `strictObject` зөвшөөрдөггүй. Хэрэгтэй бол (жишээ нь
   аудит, хоцрол хэмжих) backend-д нэмэх, үгүй бол firmware-ээс хасах.
4. **`data`-ийн төрөл.** Backend мөр (SMS-ийн `v12.6,L1,E0` хэлбэр) хүлээнэ; firmware `{key: int|bool}` объект
   илгээнэ. Түлхүүрийн нэр, нэгжийг (`vbat_mv` ↔ `batteryMv`, `engine` ↔ `engineRunning`, `lat_e7` ↔ `latE7`)
   нэг мөр тогтоох хэрэгтэй. Байршлыг зөвшөөрөлгүй үед хадгалахгүй дүрэм аль хэлбэрт ч хэвээр байх ёстой.
5. **`replay` тэмдэг.** Backend зөвшөөрдөг, firmware илгээдэггүй (cache-аас дахин илгээсэн result-ийг ялгахгүй).
   Backend аль ч тохиолдолд `duplicate` гэж үздэг тул нөлөөгүй; spec-ээс хасах эсвэл firmware-д нэмэх.
6. Нийцтэй хэсэг: `cmd_id` (UUID), `status`-ын үгс, `reason`-ий хэлбэр (`^[A-Z][A-Z0-9_]{0,31}$`), `v: 1`,
   хэмжээ (640 ≤ 2048), QoS1, ack-гүй шууд ирсэн result-ийг backend хүлээн авдаг.
