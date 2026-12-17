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
