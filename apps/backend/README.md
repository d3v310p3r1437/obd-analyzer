# @obda/backend — Backend API v1

Утасны дугаар + нэг удаагийн кодоор (OTP) нэвтрэх, машин, тайлан, тайлан хуваалцах холбоос, офлайн sync,
хувийн мэдээллийн эрх (экспорт, бүртгэл устгах), AI оношилгоо, T2 telematics төхөөрөмж (холбох, телеметр,
сэрэмжлүүлэг). PLAN §6.6.

> **Хөгжүүлэлтийн хувилбар.** Бодит SMS үйлчилгээ, төхөөрөмжийн CA, KMS хараахан байхгүй (эзэмшигчийн
> шийдвэр — `docs/OWNER-ACTIONS.md`). `NODE_ENV=production` үед сервер **эхлэхээс татгалзана**. Өгөгдлийн
> бүх хадгалалт PostgreSQL дээр ажиллах боломжтой (`DATA_STORE=postgres`, `DEVICE_STORE=postgres`).

## Ажиллуулах

```
NODE_ENV=development pnpm --filter @obda/backend start  # http://127.0.0.1:3000, SMS код консолд хэвлэгдэнэ (зөвхөн dev)
pnpm --filter @obda/backend test
# PostgreSQL + TimescaleDB дээр (өгөгдөл дахин эхлүүлэхэд хадгалагдана):
NODE_ENV=development DATA_STORE=postgres DEVICE_STORE=postgres DATABASE_URL=postgres://… pnpm --filter @obda/backend start
OBDA_TIMESCALE_URL=postgres://… pnpm --filter @obda/backend test   # store-ийн гэрээт тестийг бодит DB дээр
```

## Бүтэц

```
src/
  config.ts              Орчны хувьсагч (zod) — production-д dev хэсгүүдийг татгалзана
  app.ts                 Composition root: порт → адаптер → сервис (framework-гүй)
  ports/                 Порт (interface): repositories.ts, sms-sender.ts, records.ts
  adapters/memory.ts     In-memory repository + rate limiter — ЗӨВХӨН dev/тест
  adapters/sms.ts        OutboxSmsSender (тест), ConsoleSmsSender (dev) — ЗӨВХӨН dev/тест
  auth/                  OtpService (OTP), SessionService (access/refresh token)
  vehicles/              VehicleService (VIN-ийг hash + маскаар)
  reports/               ReportService (тайлан, хуваалцах холбоос)
  sync/                  RecordStore (хувилбар, optimistic concurrency, tombstone), SyncService (push/pull)
  privacy/               PrivacyService (экспорт, бүртгэл устгах)
  devices/               DeviceService (бүртгэл, claim code-оор холбох, unbind, сертификат), claim-code.ts
  telemetry/             TelemetryService (ingest + унших), zod schema, timescale.ts (SQL)
  alerts/                rules.ts (цэвэр дүрмүүд), AlertService (төлөв, хадгалах, мэдэгдэх)
  commands/              CommandService (алсын команд: гарын үсэг, MQTT, хариу, хугацаа, аудит), schema.ts
  ports/commands.ts      CommandStore, CommandAuditStore (append-only), CommandSigner (KMS)
  adapters/command-signer.ts  none (анхдагч, 503), local-dev (PEM файл, ЗӨВХӨН хөгжүүлэлт)
  ports/devices.ts       DeviceRepository, TelemetryStore, AlertStore, CertificateIssuer, AlertNotifier
  adapters/memory-devices.ts, certificate-issuer.ts (none), alert-notifier.ts (log)
  shared/                crypto (@noble/hashes), phone, vin, json, errors, clock, logger, client-ip
  http/                  Api (zod шалгалт + сервис дуудах), http-core (алдааны хариу, bearer token)
  nest/                  NestJS-ийн нимгэн давхарга: controller, AuthGuard, exception filter, module
  main.ts                HTTP сервер эхлүүлэх
adapters/postgres/       PostgreSQL адаптерууд: core.ts (хэрэглэгч, OTP, session/token, бичлэг, холбоос),
                         devices.ts, commands.ts, migrations.ts (migration runner), pool.ts (`pg`)
sql/00N_*.sql            Migration-ууд (001 телеметр TimescaleDB, 002 төхөөрөмж, 003 команд, 004 үндсэн өгөгдөл)
prisma/schema.prisma     Өмнөх төлөвлөгөө — ЗӨВХӨН баримт (Prisma суулгаагүй; `sql/` нь үнэн эх)
```

Бизнесийн логик бүхэлдээ framework-гүй (`src/index.ts`-ээр экспортлоно). NestJS-ийн давхарга зөвхөн
`Api`-г дуудна, тиймээс тестүүд NestJS-гүйгээр сервис болон `Api`-г шууд шалгана.

## Модулиуд

- **auth (OTP)** — E.164 дугаар (анхдагч +976, зөвшөөрсөн улсын код л), 6 оронтой код CSPRNG-ээс (modulo
  bias-гүй). Кодыг зөвхөн HMAC-SHA256 (серверийн pepper, HKDF-ээр гаргасан түлхүүр) хэлбэрээр хадгална;
  constant-time харьцуулалт; 5 минутын хугацаа; 5 буруу оролдлогын дараа хүчингүй; нэг удаа ашиглана;
  дахин илгээх cooldown; дугаар болон IP-ээр (IPv6 → /64) хязгаар. Хэрэглэгч бүртгэлтэй эсэхийг хариунаас
  мэдэх боломжгүй (бүх тохиолдолд `invalid_code`). Лог-д код, бүтэн дугаар бичихгүй; дугаарыг өөрийг нь
  хадгалахгүй (HMAC түлхүүр + `+976****2233` маск).
- **sessions** — opaque access (15 мин) ба refresh (30 хоног) token, зөвхөн HMAC-аар хадгална. Refresh бүрт
  эргүүлнэ (rotation); хуучин refresh token дахин ирвэл тухайн session (family)-г бүхэлд нь цуцална.
  Session-ий дээд нас 90 хоног. Logout, бүх төхөөрөмжөөс гарах.
- **vehicles** — эзэмшигчээр хязгаарласан CRUD. VIN-ийг бүтнээр нь хадгалах/буцаахгүй: keyed hash (тааруулах)
  + сүүлийн 6 тэмдэгт. 17 тэмдэгтгүй JDM рамын дугаар зөвшөөрнө. Шинэчлэлт `version` шаардана.
- **reports** — JSON тайлан (zod, 256 KiB, гүн/зангилааны хязгаар); агуулга дахь VIN төст утгыг маскална.
  Жагсаах/авах/устгах. Хуваалцах холбоос: санамсаргүй token (зөвхөн hash хадгална), хугацаатай (анхдагч 7,
  дээд 30 хоног), цуцлах боломжтой; зөвхөн унших, эзэмшигчийн мэдээлэлгүй, VIN маскласан харагдац.
- **sync** — клиентийн UUID, хувилбар, push-д optimistic concurrency (хуучин `baseVersion` → `conflict` +
  серверийн хувилбар, хэзээ ч чимээгүй дарж бичихгүй), cursor-оос хойших pull, устгасныг tombstone-оор,
  ижил push давтахад өөрчлөлтгүй (`unchanged`), хэрэглэгч бүрээр тусгаарласан.
- **privacy** — `GET /v1/me/export` (бүх өгөгдөл), `DELETE /v1/me` (`{"confirm":"DELETE"}`; бүх session,
  холбоос, бичлэг, хэрэглэгчийг устгана; төхөөрөмжүүдийг чөлөөлж, телеметр/сэрэмжлүүлгийг устгана).
- **devices / telemetry / alerts (P3-06)** — `docs/specs/device-provisioning.md`. Шошгон дээрх claim code-оор
  (зөвхөн keyed hash хадгална) төхөөрөмжийг өөрийн машинд холбох; үл мэдэгдэх ID, буруу код, түгжээ — ижил
  `invalid_claim`. Телеметрийг MQTT bridge (хараахан байхгүй) `TelemetryService.ingestTelemetry/ingestEvent`-ээр
  оруулна; байршлыг зөвхөн зөвшөөрөлтэй үед хадгална. Сэрэмжлүүлгийн дүрмүүд цэвэр функц, босго heuristic.
  Үйлдвэрийн `register`/`issueCertificate`/`setStatus` нь HTTP-гүй дотоод функц.

## HTTP API (`/v1`)

Бүх endpoint `Authorization: Bearer <access token>` шаардана (анхдагчаар хаалттай global guard). Үл
хамаарал (`@Public()`): `POST auth/otp/request`, `POST auth/otp/verify`, `POST auth/refresh` (refresh
token өөрөө баталгаа), `GET shared/:token`.

| Method | Зам | |
|---|---|---|
| POST | `auth/otp/request` · `auth/otp/verify` · `auth/refresh` | нэвтрэх |
| POST/GET | `auth/logout` · `auth/logout-all` · `auth/sessions` | session |
| GET/DELETE | `me` · `me/export` | бүртгэл, экспорт, устгах |
| GET/POST | `vehicles` · `vehicles/match` | |
| GET/PATCH/DELETE | `vehicles/:id` | |
| GET/POST | `reports` (`?vehicleId=`) | |
| GET/DELETE | `reports/:id` | |
| GET/POST | `reports/:id/share-links` · DELETE `reports/:id/share-links/:linkId` | |
| GET | `shared/:token` | нийтэд, зөвхөн унших |
| GET/POST | `sync/pull?cursor=&limit=` · `sync/push` | |
| POST | `ai/diagnose` · GET `kb/dtc/:code` | AI оношилгоо, KB |
| GET/POST | `devices` · `devices/claim` | өөрийн төхөөрөмж, claim code-оор холбох |
| GET/PATCH/DELETE | `devices/:id` | машин солих, байршлын зөвшөөрөл, unbind |
| GET | `devices/:id/telemetry/latest` · `devices/:id/telemetry?from=&to=&limit=&cursor=` · `devices/:id/alerts?limit=` | |
| POST/GET | `devices/:id/commands` (`?limit=&cursor=`) · GET `devices/:id/commands/:commandId` | алсын команд (`docs/specs/command-protocol.md §7`) |

Оролт бүрийг zod-оор шалгана (үл мэдэгдэх талбар татгалзана). Хүсэлтийн биеийн хязгаар 512 KiB (зөвхөн
JSON). Алдааны хариу `{ "error": { "code", "message"? } }`; stack trace, дотоод мессеж клиентэд очихгүй.
Хариунд `Cache-Control: no-store` болон helmet-тэй адил аюулгүй байдлын header.

## Орчны хувьсагч

| Хувьсагч | Анхдагч | Тайлбар |
|---|---|---|
| `NODE_ENV` | *заавал* | `development`, `test`, `production`-ийн аль нэг. Тохируулаагүй бол сервер эхлэхгүй; `production` бол доорх dev хэсгүүдийг татгалзана |
| `HOST` / `PORT` | `127.0.0.1` / `3000` | |
| `TRUST_PROXY_HOPS` | `0` | Урд талын итгэмжлэгдсэн proxy-ийн тоо; 0 бол `X-Forwarded-For`-ийг үл тооно. Host бүрийн утга: `docs/deploy/pilot-free-cloud.md §6` (Render = 1) |
| `STEP_UP_REQUIRED` | `1` | UNLOCK/ENGINE_START/ENGINE_STOP-д серверийн шалгасан step-up баталгаа. `0`-ийг production ба `PILOT_MODE` татгалзана (зөвхөн хөгжүүлэлтэд). Машин хуваалцах, экспорт, бүртгэл устгах, бүх төхөөрөмжөөс гарах, төхөөрөмж салгахад энэ утгаас үл хамааран заавал |
| `SERVER_SECRET` | dev-д санамсаргүй | ≥32 байт; бүх HMAC түлхүүр HKDF-ээр үүнээс гарна. Production-д заавал |
| `SMS_PROVIDER` | `console` (тест: `outbox`) | Зөвхөн dev илгээгч байгаа; production-д татгалзана. `HOST` loopback биш бол (`0.0.0.0` г.м.) татгалзана |
| `ALLOW_DEV_SMS` | `0` | `1` бол dev илгээгчийг loopback биш `HOST` дээр зөвшөөрнө (зөвхөн хаалттай тест сүлжээнд). Production-д нөлөөгүй |
| `PILOT_MODE` | `0` | `1`: үнэгүй cloud pilot (`docs/deploy/pilot-free-cloud.md`). `NODE_ENV=development` дээр хамгаалалттай: `SERVER_SECRET`, `DATA_STORE`/`DEVICE_STORE=postgres`, `sslmode=verify-full`, `SMS_PROVIDER=console` заавал; `COMMAND_SIGNER`, `SMS_KEY_VAULT`, `KID_SYNC`, `MQTT_BRIDGE` унтраастай байх ёстой |
| `CORS_ALLOWED_ORIGINS` | — | Вэб/PWA өөр origin-оос дуудах үед: таслалаар тусгаарласан яг origin (`https://app.example.mn`). Хоосон бол CORS header огт байхгүй. Credentials зөвшөөрөхгүй (bearer token) |
| `DATA_STORE` | `memory` | Хэрэглэгч, OTP, session/token, машин/тайлан/тэмдэглэл, хуваалцах холбоос: `memory` эсвэл `postgres` (`sql/004_core_stores.sql`). Production-д `memory`-г татгалзана. Rate limiter аль ч үед процесс дотор (memory) |
| `OTP_TTL_SECONDS` | `300` | *эзэмшигчийн шийдвэр* |
| `OTP_MAX_ATTEMPTS` | `5` | *эзэмшигчийн шийдвэр* |
| `OTP_RESEND_COOLDOWN_SECONDS` | `60` | *эзэмшигчийн шийдвэр* |
| `OTP_MAX_SENDS_PER_PHONE_PER_HOUR` / `_PER_DAY` | `5` / `10` | *эзэмшигчийн шийдвэр* |
| `OTP_MAX_SENDS_PER_IP_PER_HOUR` | `20` | *эзэмшигчийн шийдвэр* |
| `OTP_MAX_VERIFIES_PER_IP_PER_HOUR` | `60` | *эзэмшигчийн шийдвэр* |
| `OTP_MAX_SENDS_GLOBAL_PER_HOUR` / `_PER_DAY` | `200` / `1000` | Серверийн нийт нэвтрэх SMS-ийн дээд хэмжээ (SMS зардал). 80%-д хүрэхэд `ALERT otp sms budget 80% used` warn лог, хэтэрвэл 429 + `ALERT ... used up` error лог (цонх тутам нэг удаа). `DATA_STORE=postgres` үед бүх instance-д хуваалцана |
| `OTP_ALLOWED_COUNTRY_CODES` | `976` | SMS pumping-аас сэргийлж гадаад дугаарыг хаана |
| `ACCESS_TOKEN_TTL_SECONDS` | `900` | *эзэмшигчийн шийдвэр* |
| `REFRESH_TOKEN_TTL_SECONDS` | `2592000` (30 хоног) | *эзэмшигчийн шийдвэр* |
| `SESSION_MAX_AGE_SECONDS` | `7776000` (90 хоног) | *эзэмшигчийн шийдвэр* |
| `SHARE_LINK_DEFAULT_TTL_SECONDS` / `SHARE_LINK_MAX_TTL_SECONDS` | 7 / 30 хоног | |
| `DEVICE_CA_PROVIDER` | `none` | Төхөөрөмжийн mTLS CA. `none` = тохируулаагүй (`503 not_configured`); production-д татгалзана |
| `ALERT_NOTIFIER` | `log` | Зөвхөн alert id/төрөл/ноцтой байдлыг логлоно; push/SMS — *эзэмшигчийн шийдвэр* |
| `TELEMETRY_RETENTION_DAYS` | `90` | Телеметр, сэрэмжлүүлэг хадгалах хугацаа (SECURITY §6) |
| `TELEMETRY_MAX_MESSAGES_PER_DEVICE_PER_MINUTE` | `60` | Төхөөрөмж тутмын ingest хязгаар |
| `DEVICE_STORE` | `memory` | Төхөөрөмж, телеметр, сэрэмжлүүлэг, командын хадгалалт: `memory` эсвэл `postgres` (PostgreSQL + TimescaleDB; TimescaleDB байхгүй бол `001`-ийг энгийн хүснэгтээр үүсгэнэ). `postgres` бол `DATA_STORE=postgres` заавал (`devices.user_id` → `users`). Production-д `memory`-г татгалзана |
| `DATABASE_URL` | — | `DATA_STORE` эсвэл `DEVICE_STORE` нь `postgres` үед заавал, `postgres://…`; хоёулаа нэг pool-оор. Нууц: логлохгүй. Production-д loopback биш бол `sslmode=verify-full` |
| `DATABASE_POOL_MAX` | `10` | Холболтын pool |
| `DB_MIGRATE_ON_START` | `1` (production: `0`) | Эхлэхдээ `sql/`-ийн migration-уудыг ажиллуулах. Production-д `pnpm --filter @obda/backend db:migrate` |
| `MQTT_BRIDGE` | `none` | `mqtt` бол EMQX-ээс телеметр/event, командын ack/result уншиж, команд илгээнэ (`docs/specs/device-provisioning.md §4.1`) |
| `MQTT_URL` | — | `mqtts://host:port`; `mqtt://` зөвхөн loopback брокер, production-д хориотой. Нэр/нууц үг URL-д байж болохгүй |
| `MQTT_CA_FILE` / `MQTT_CERT_FILE` / `MQTT_KEY_FILE` | — | PEM файлын зам: брокерын CA (production-д заавал), backend-ийн клиент сертификат ба түлхүүр (mTLS, `mqtts://` үед заавал) |
| `MQTT_CLIENT_ID` | `obda-backend-bridge-<санамсаргүй>` | |
| `MQTT_MAX_IN_FLIGHT` | `64` | Нэг зэрэг ingest хийх мессеж; илүүг хаяж тоолно |
| `SCHEDULER` | `interval` (тест: `none`) | Үечилсэн ажлууд: offline шалгалт, retention. Олон instance бол нэгээс бусдад нь `none` |
| `OFFLINE_SWEEP_INTERVAL_SECONDS` | `300` | `device_offline` шалгалтын давтамж (60…3600) |
| `RETENTION_PURGE_INTERVAL_SECONDS` | `86400` | Хуучин телеметр/сэрэмжлүүлэг/командын бичлэг устгах давтамж (3600…604800) |
| `COMMAND_SIGNER` | `none` | Алсын командын гарын үсэг (KMS). `none` = `503 signer_not_configured`; `local-dev` = PEM файлаас, production-д татгалзана. Бодит KMS — *эзэмшигчийн шийдвэр* |
| `COMMAND_SIGNER_KEY_FILE` | — | `local-dev` үед заавал: шифрлээгүй P-256 private key (PEM). Түлхүүрийг логлохгүй |
| `COMMAND_TTL_SECONDS` | `30` | Командын `expires_at` (10…120); ack ирээгүй бол `expired NO_ACK` |
| `COMMAND_RESULT_TIMEOUT_SECONDS` | `120` | Ack-ийн дараа хариу хүлээх (30…900); дараа нь `expired NO_RESULT` |
| `COMMAND_RETENTION_DAYS` | `90` | Командын бичлэг хадгалах (аудит тусдаа, устгагдахгүй) |
| `COMMAND_EXPIRY_INTERVAL_SECONDS` | `15` | Хугацаа нь дууссан командыг шалгах давтамж (5…300) |

Тохиргооны алдааны мессеж хувьсагчийн нэрийг л заана, утгыг хэзээ ч хэвлэхгүй.

## Зөвхөн хөгжүүлэлтийн хэсгүүд

- `ConsoleSmsSender` — OTP кодыг консолд хэвлэнэ (дугаар маскласан). Зөвхөн `NODE_ENV=development` эсвэл
  `test` үед үүснэ (тохируулаагүй/өөр утгатай бол татгалзана); `loadConfig` болон `createServices` хоёулаа
  production болон loopback биш host дээр (`ALLOW_DEV_SMS=1`-гүй бол) татгалзана.
- `OutboxSmsSender` — тестэд кодыг санах ойд хадгална.
- `adapters/memory.ts` — дахин эхлүүлэхэд өгөгдөл алдагдана. Rate limiter нь `DATA_STORE=postgres` үед ч
  процесс дотор хэвээр (OTP-ийн IP хаягийн түлхүүрийг DB-д хадгалахгүйн тулд); олон instance-д хуваалцсан
  хязгаар (Redis, PLAN §4.1) хэрэгтэй. OTP оролдлогын тоолуур нь challenge-ийн мөрөнд DB дотор тул олон
  instance дээр ч зөв.
- `LocalDevCommandSigner` (`COMMAND_SIGNER=local-dev`) — командын гарын үсгийн түлхүүрийг процессын санах ойд
  барина (SECURITY §4 KMS/HSM шаарддаг тул production-д татгалзана). Хөгжүүлэлтийн түлхүүр:
  `openssl genpkey -algorithm EC -pkeyopt ec_paramgen_curve:P-256 -out dev-command-key.pem` (репод бүү хийгээрэй).
  Эхлэхдээ public key-ийн `signerKeyId`-г логлоно; public key-г dev төхөөрөмжид pin хийнэ.
- Migration `004_core_stores` нь `devices.user_id → users` гадаад түлхүүр нэмнэ. Өмнө нь `DEVICE_STORE=postgres`,
  `DATA_STORE=memory`-оор ажилласан dev DB-д in-memory хэрэглэгчтэй холбосон төхөөрөмж үлдсэн бол migration
  бүхэлдээ (transaction) татгалзана: тэр dev DB-г шинээр үүсгэх эсвэл төхөөрөмжүүдийг unbind хийнэ.
- `SERVER_SECRET` өгөөгүй үед санамсаргүй түлхүүр — дахин эхлүүлэхэд бүх session хүчингүй болно.

## Дараагийн алхам (эзэмшигчийн шийдвэрийн дараа)

1. SMS үйлчилгээ үзүүлэгчийн адаптер (`SmsSender`, `productionReady: true`).
2. Хугацаа нь дууссан token, цуцлагдсан session, tombstone-ийг цэвэрлэх ажил (OTP challenge-ийг retention
   ажил 1 хоногийн дараа устгадаг). Rate limiter `DATA_STORE=postgres` үед PostgreSQL-д хуваалцсан (`008_rate_limits`).
3. Өгөгдөл хадгалах хугацаа (tombstone, цуцлагдсан session, лог) — бодлогын дагуу цэвэрлэгээ.
