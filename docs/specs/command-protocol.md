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
Гарын үсэг: `sig = Ed25519(server_sk, canonical_json)` → `{"payload": <above>, "sig": "<base64url>"}`.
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
Хариу SMS болон MQTT Ed25519-ийн векторуудыг TASK P0-05-д нэмнэ.
Сөрөг векторууд (буруу MAC, хуучин ctr, өөр device_id, буруу формат) заавал байна.
