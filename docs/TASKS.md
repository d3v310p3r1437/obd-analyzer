# TASKS.md — Даалгаврын жагсаалт

Статус: `[ ]` хийгдээгүй · `[~]` хийгдэж байна · `[x]` дууссан · `[!]` хүн шийдвэр гаргах/hardware шаардлагатай.
Нэг даалгавар = нэг PR. Хамаарал (→) дууссаны дараа эхэлнэ.

---

## P0 — Суурь (2 долоо хоног)

- [x] **P0-01 Monorepo scaffold**
  pnpm workspaces, Turborepo, TS strict суурь config, ESLint/Prettier, Vitest, `packages/*` болон `apps/*` хоосон багцууд, GitHub Actions (lint/typecheck/test).
  *Шалгуур:* `pnpm -w lint typecheck test` ногоон; CI ажиллана.
  *Тэмдэглэл:* локалд ногоон. `.github/workflows/ci.yml` бэлэн — GitHub remote холбогдоогүй тул CI-г GitHub дээр хараахан ажиллуулаагүй.

- [x] **P0-02 Hex/байтын туслах функцууд** (→P0-01) `packages/core/src/bytes/`
  hex↔Uint8Array, u16/u32 BE/LE, bit талбар, base64url. *Шалгуур:* тестийн хамрах хүрээ 100%.

- [x] **P0-03 Симулятор v0** (→P0-01) `tools/simulator/`
  Python багц `obdsim`: (a) `vcan0` дээр ECU эмулятор (Mode 01 PID 0x00/0x0C/0x0D/0x05, Mode 03/04/09 VIN), YAML-аар тохируулна; (b) TCP дээр ELM327 AT эмулятор (ATZ, ATE0, ATL0, ATS0, ATH1, ATSP0, ATDPN, OBD хүсэлт); (c) trace replay. README-д Linux, WSL-ийн тохиргооны заавар.
  *Шалгуур:* pytest; `nc localhost 35000` → `ATZ` → `ELM327 v1.5` хариу ирнэ.
  *Тэмдэглэл:* pytest 75 ногоон (Docker python:3.11). Бодит `vcan0` тест Docker Desktop-ийн kernel-д vcan модуль байхгүй тул алгасагдсан; CI (ubuntu)-д ажиллуулахаар тохируулсан. ECU-CAN логикийг python-can `virtual` bus-аар тестэлсэн.

- [x] **P0-04 Transport interface + TCP transport** (→P0-02) `packages/core/src/transport/`
  `Transport` interface; Node-д зориулсан `TcpTransport` (тестийн зориулалтаар, core-оос тусдаа `packages/core-node`).

- [x] **P0-05 Командын протоколын сан** (→P0-02) `packages/protocol/`
  `deriveUserKey`, `encodeSms`, `verifySms`, `encodeSmsReply`, MQTT canonical JSON + Ed25519 sign/verify. `docs/specs/test-vectors/sms-v1.json`-оор тэнцэх. Хариу SMS, Ed25519, сөрөг векторуудыг **нэмж үүсгээд** JSON-д хадгал. `SECURITY-REVIEW`.
  *Шалгуур:* бүх вектор тэнцэнэ; сөрөг тохиолдлууд бүгд татгалзагдана.
  *Тэмдэглэл:* 144 тест ногоон. Шинэ векторыг TS-ээс хамааралгүй Python лавлах generator (`test-vectors/gen/`) үүсгэсэн. Spec-ийн тодорхойгүй хэсгийн шийдлүүдийг `command-protocol.md §6`-д САНАЛ болгон бичсэн. **SECURITY-REVIEW: хүний хяналт хүлээгдэж байна.**

- [x] **P0-06 CLI `obda`** (→P0-03, P0-04) `tools/cli` (TS)
  `obda vin`, `obda dtc`, `obda pid 0C` — симулятортой ажиллана. (P1-ийн core-ийг туршихад ашиглана.)
  *Тэмдэглэл:* зөвхөн унших (04/10/14/27/2E/2F/31 service-ийг татгалзана). ELM session болон decoder нь түр хувилбар — P1-01/02/03/04/05-аар core-ийн хэрэгжүүлэлтээр солино. obdsim-тэй E2E тест (`OBDSIM_PORT`) ногоон.

- [!] **P0-07 Hardware худалдан авалт**: BLE адаптер ×2 (STN), USB-CAN анализатор, 12V тэжээл, задаргааны ECU (bench).
- [!] **P0-08 Trace бичлэг**: 5 туршилтын машинаас холбох, VIN, DTC, 20 PID-ийн лог (`tools/simulator/traces/`).

## P1 — MVP оношлогч (10 долоо хоног)

### Core
- [x] **P1-01 ELM/STN driver** (→P0-04) — AT state machine, init дараалал, протокол тодорхойлох, хуурамч ELM327 илрүүлэх, `NO DATA`/`CAN ERROR`/`BUFFER FULL` зохицуулах, multi-frame хариу нэгтгэх.
  *Тэмдэглэл:* `packages/core/src/elm/` — `ElmDriver` (init, ATI/STI/AT@1-ээр адаптер таних, clone-ийн heuristic, ATDPN-ээр протокол, CAN 11/29 бит ба non-CAN header parse, ISO-TP multi-frame нэгтгэл, команд дараалалд оруулах, timeout/abort дараах ATI-ээр resync). Төлөв өөрчлөх service (04/10/14/27/2E/2F/31)-ийг анхдагчаар хаана. obdsim-тэй integration тест ногоон; CLI энэ driver руу шилжсэн. Бодит адаптер дээрх шалгалт P0-07-оос хамаарна. K-Line-ийн олон мөрт хариуны нэгтгэл P1-05/P1-07-д.
- [x] **P1-02 ISO-TP** (→P0-02) — SF/FF/CF/FC, 11/29 бит, timeout (N_Bs, N_Cr); property-based тест.
  *Тэмдэглэл:* `packages/core/src/isotp/` — frame кодчлол, sans-I/O `IsoTpSender`/`IsoTpReceiver` (N_Bs, N_Cr, N_WFTmax, BS/STmin, overflow), `CanBus` дээрх async `IsoTpChannel` (11/29 бит, functional/physical id). fast-check-ээр property тест. Зөвхөн classic CAN (8 байт); CAN FD болон extended addressing ороогүй.
- [x] **P1-03 OBD-II Mode 01/02** — дэмжигдсэн PID bitmap, SAE J1979-ийн нийтлэг ~60 PID-ийн декодер (томьёо, нэгж, мин/макс).
  *Тэмдэглэл:* `packages/core/src/obd2/` — ~90 PID (SAE J1979 стандарт томьёо, нэгж, мин/макс, mn/en нэр), дэмжигдсэн PID bitmap, multi-PID хариу, Mode 02 freeze frame (PID 02 = DTC). PID 01/41-ийн readiness-ийн дэлгэрэнгүйг P1-06-д. CLI энэ decoder руу шилжсэн.
- [x] **P1-04 Mode 03/07/0A/04 + DTC decode** — P/C/B/U, олон ECU-ийн хариу, ECU бүрээр бүлэглэх.
  *Тэмдэглэл:* `packages/core/src/obd2/dtcs.ts` — 03/07/0A (CAN: count byte заавал; non-CAN: мессеж бүрт 3 slot), ECU-ээр бүлэглэх, давхардал арилгах, ECU тус бүрийн 7F/алдааг хадгалах, P/C/B/U ба SAE/үйлдвэрлэгчийн ангилал (J2012). ECU-ийн "ердийн үүрэг" (7E8=хөдөлгүүр) нь `verified: false`. Mode 04: зөвхөн request/response — гүйцэтгэх урсгал P1-15-д (driver анхдагчаар хаана).
- [x] **P1-05 Mode 09** — VIN, CALID, CVN, ECU нэр.
  *Тэмдэглэл:* `packages/core/src/obd2/mode09.ts` — CAN (NODI) ба non-CAN (seq-ээр эрэмбэлсэн 4 байтын хэсгүүд) нэгтгэл, VIN (17 тэмдэгт биш бол `valid17: false` — JDM арлын дугаарыг хадгална), `maskVin` (лог, сүүлийн 6 тэмдэгт), CALID, CVN, ECU нэр; ECU тус бүрийн 7F/алдаа. CLI `vin` энэ рүү шилжсэн.
- [x] **P1-06 Readiness + PID 0x01/0x21/0x31/0x4D/0x4E** — "код саяхан арилгасан эсэх"-ийн дохио.
  *Тэмдэглэл:* `packages/core/src/obd2/readiness.ts` — PID 01/41-ийн бүх monitor (бензин/дизель тус тусдаа, mn/en нэр), `summarizeReadiness`, `assessRecentClear` (PID 31/30/4E + удаан monitor-ууд → likely/possible/unlikely/unknown). Босго утгууд нь heuristic (`heuristic: true`) — P0-08-ийн бодит trace-аар тохируулах; батарей салгах нь ижил дохио өгдөг гэж тэмдэглэнэ.
- [x] **P1-07 K-Line (ISO 9141-2/14230)** — ELM-ээр дамжуулан (ATSP3/4/5), init-ийн алдааг зохицуулах.
  *Тэмдэглэл:* Driver: `protocolFallback` (жишээ нь [5, 4, 3]) — auto хайлт холбогдож чадахгүй бол протоколыг нэг нэгээр оролдоно, оролдлого хооронд завсарлага; 0100 probe-ийн timeout 10 сек (5-baud init удаан). Симулятор: `vehicle.protocol` 3/4/5, BUS INIT, KWP/ISO 9141 header + checksum, K-Line олон мессежт хариу. obdsim K-Line-тай E2E тест (`OBDSIM_KLINE_PORT`) ногоон. Бодит K-Line машин дээрх шалгалт P0-07/P0-08-аас хамаарна.
- [x] **P1-08 Session API** — `scanVehicle()`, `readAllDtcs()`, `streamPids(ids, hz)` AbortSignal-тэй; trace replay golden тестүүд (P0-08-ийн бичлэгээр).
  *Тэмдэглэл:* `packages/core/src/session/` — `DiagnosticSession` (зөвхөн унших 01/03/07/09/0A; хүсэлт хооронд ≥100 мс = SECURITY §2-ын 10 хүсэлт/сек), `scanVehicle` (алхам бүр алдаанд тэсвэртэй, `errors`-д бүртгэнэ), `readAllDtcs`, `streamPids` (1–10 Hz, CAN дээр 6 PID/хүсэлт, `effectiveHz`). `src/trace/` — TS trace parser + `TraceRequester`; `tools/simulator/traces/**/*.log` бүрийг `.golden.json`-тай харьцуулна. **Одоогоор зөвхөн зохиомол trace бий — P0-08-ийн бодит бичлэгийг нэмж golden тест болгоно.**

### Мэдлэгийн сан
- [x] **P1-09 `dtc-kb` schema + build** — zod schema, YAML → SQLite/JSON build, валидаци.
  *Тэмдэглэл:* zod schema (`drive_ok` нь yes/caution/no enum, `sources` заавал, `review` draft/reviewed), агуулгын validator (давхардал, систем, дараалал, severity 3 ↔ drive_ok, аюулгүй байдлын сэдэв → `professional_required`), `build:kb` → JSON + SQL (expo-sqlite-д native dependency-гүй), `createKb().lookup(code, { make })`. Жишээ 5 код (draft). Агуулгын заавар: `docs/specs/dtc-kb.md`.
- [~] **P1-10 300 P0 кодын Монгол контент** — өөрийн үгээр бичих; severity, drive_ok, шалтгаанууд, шалгах алхмууд. `[!]` Засварчин 1 хүн хянах.
  *Тэмдэглэл:* 301 P0 код (`packages/dtc-kb/data/P/*.yaml`) — бүгд `review: draft`. Ижил бүлгийн кодууд (мэдрэгчийн хэлхээ бага/өндөр, цилиндр бүрийн misfire/форсунк/ороомог, соленоид г.м.) нийтлэг шалтгаан, шалгах алхамтай. Аюулгүй байдал: P0217/P0218/P0524/P0093/P0AA6 → `drive_ok: no`; P0093 (түлш), P0A7F/P0A80/P0AA6 (өндөр хүчдэл) → `professional_required`. **[!] Засварчны хяналт хүлээгдэж байна** — хянасны дараа `[x]`.

### Мобайл
- [x] **P1-11 App scaffold** — Expo dev build, навигаци, i18n (mn/en), дизайн токенууд, Zustand.
  *Тэмдэглэл:* Expo SDK 57 (blank-typescript загвараас), expo-router (onboarding + 4 таб), i18next (mn үндсэн/en, төхөөрөмжийн хэлээр), дизайн токен (цайвар/бараан, WCAG AA тодрол, DTC severity өнгө), Zustand (settings, garage — VIN-ийг маскалж харуулна). `metro.config.js` нь `packages/*`-ийн `.js` импортыг шийднэ. Шалгалт: Vitest (логик), tsc, expo-doctor 21/21, Metro Android bundle (CI-д). Төхөөрөмж дээр ажиллуулж үзээгүй. Тохиргоо санах ойд л хадгалагдана.
- [x] **P1-12 BLE transport** — `react-native-ble-plx`, адаптер хайх, GATT service/characteristic автоматаар тодорхойлох, дахин холбогдох, зөвшөөрлийн урсгал (Android 12+, iOS).
  *Тэмдэглэл:* `packages/core/src/ble/` — `BleLink` interface, `BleTransport` (MTU-гаар хувааж бичих, notification → ChunkQueue, салгалт → TransportClosedError), GATT профайл сонголт (FFF0/FFE0/Vgate iCar — `verified: false`; бусдад heuristic), адаптер шүүх, `connectWithRetry` (backoff). `apps/mobile/src/ble/` — react-native-ble-plx адаптер, зөвшөөрөл (Android 12+/≤11, iOS), скан, Bluetooth төлөв. Prebuild-ийн manifest шалгасан (`neverForLocation`). **Бодит адаптер/утсан дээр шалгаагүй — P0-07-оос хамаарна.**
- [x] **P1-13 Гараж + холболтын урсгал** — VIN-ээр машин үүсгэх, протокол/ECU-ийн жагсаалт.
  *Тэмдэглэл:* `apps/mobile/src/connection/` — холболтын store (зөвшөөрөл → Bluetooth төлөв → скан (OBD адаптер эхэнд) → BLE холболт (retry) → ELM init (K-Line fallback) → ECU жагсаалт + VIN → гараж). **Хатуу дүрэм 4:** хэрэглэгч "гал асаалттай" гэж баталгаажуулаагүй бол машин руу OBD хүсэлт илгээхгүй. Мэдэгдэж буй VIN бол байгаа машиныг сонгоно; VIN-гүй JDM машиныг ч нэмнэ. `connect` дэлгэц, Оношлогоо табд адаптер/протокол/ECU/VIN (маскласан). Логикийг Vitest-ээр (BLE дээрх хуурамч ELM) шалгасан; утсан дээр шалгаагүй.
- [x] **P1-14 Алдаанууд дэлгэц** — ECU-ээр бүлэглэх, severity өнгө, KB тайлбар, freeze frame.
  *Тэмдэглэл:* core `readFreezeFrame` (02 00/02 02 + дэмжигдсэн PID-ууд, ECU-ээр). Апп: `dtc-store` (03/07/0A + freeze frame; freeze frame алдаа гарсан ч кодууд харагдана), хадгалагдсан/хүлээгдэж буй/байнгын → ECU → ноцтой байдлаар эрэмбэлсэн жагсаалт, severity өнгө, жолоодож болох эсэх; дэлгэрэнгүй дэлгэц (тайлбар, шалтгаан, шалгах алхам+багаж, мэргэжлийн засварчны анхааруулга, "засварчин хянаагүй" тэмдэг, freeze frame). KB-г `@obda/dtc-kb/data` (build:kb)-аас ачаална. Утсан дээр шалгаагүй.
- [x] **P1-15 DTC арилгах урсгал** — анхааруулга, баталгаажуулалт, `OBDA_LIVE`-тэй адил хамгаалалт (dev build-д симулятор).
  *Тэмдэглэл:* core `WriteGate` (хаалттай анхдагч; зөвхөн `clearDtcs` 5 сек-д 1 хүсэлтэд нээнэ) + `DiagnosticSession.clearDtcs` (хэрэглэгчийн баталгаажуулалт → `EXPO_PUBLIC_OBDA_LIVE=1` эсвэл симулятор → хөдөлгүүр унтраалттай (rpm 0) → машин зогссон (хурд 0); утга тодорхойгүй бол татгалзана). Апп: үр дагаврын тайлбар → ойлгосноо баталгаажуулах → 2 дахь баталгаажуулалт → ECU тус бүрийн үр дүн → кодыг дахин унших. Анхдагч build-д бодит машин руу бичих идэвхгүй. **SECURITY-REVIEW хүлээгдэж байна.**
- [x] **P1-16 Live data** — PID сонгох, 1–10 Hz, график (skia), бичлэг хийх → SQLite.
  *Тэмдэглэл:* core `readSupportedPids()`. Апп `live-store`: дэмжигдсэн PID-аас 8 хүртэл сонгох, 1/2/5/10 Hz (core секундэд ≤10 хүсэлтээр хязгаарлана, бодит давтамжийг харуулна), PID тус бүрийн 300 цэгийн ring buffer, react-native-skia шугаман график (4 хүртэл), SQLite бичлэг (expo-sqlite, batch-аар; VIN биш гаражийн id хадгална), жолоодох үеийн анхааруулга. obdsim-д CAN multi-PID хүсэлтийн дэмжлэг нэмсэн (E2E тест илрүүлсэн). E2E: obdsim-ээс RPM/хурдыг WebSocket-ээр урсгаж шалгасан. Утсан дээр график/SQLite-ийг шалгаагүй.
- [x] **P1-17 Тайлан** — PDF (expo-print) + хуваалцах.
  *Тэмдэглэл:* Тайлан гаргах үед `scanVehicle` + freeze frame → `buildReportModel` (KB тайлбартай) → `renderReportHtml` (бүх текст escape хийгдэнэ; VIN анхдагчаар маскалсан, хэрэглэгч сонговол бүтэн) → expo-print PDF → expo-sharing. Агуулга: машин/адаптер/протокол, товч (кодын тоо, хамгийн ноцтой, MIL), ECU тус бүрийн код + тайлбар + шалтгаан + эхний 3 шалгах алхам + анхааруулгууд, freeze frame, readiness, "саяхан арилгасан эсэх", хариуцлагын тэмдэглэл. E2E: симуляторын бодит scan-аас тайлан (маскалсан VIN). PDF-ийг утсан дээр үүсгэж шалгаагүй.
- [x] **P1-18 Симулятор горим апп-д** — dev/demo-д TCP эмулятор руу холбогдох.
  *Тэмдэглэл:* Апп obdsim руу **WebSocket**-ээр холбогдоно (`--ws-port 35080`; RN-ийн build-in WebSocket — native модульгүй. `react-native-tcp-socket` нь New Architecture дээр туршигдаагүй тул хассан). core `SocketTransport` + `ElmDriver.isSimulator()`; obdsim `AT#OBDSIM` handshake амжилттай бол л `transportKind: "simulator"` — бусад сүлжээний холболтыг бодит машин гэж үзэж DTC арилгахад `EXPO_PUBLIC_OBDA_LIVE` шаардана. Симуляторын хэсэг dev build эсвэл инженерийн горимд. Шинэ `engine-off.yaml`. E2E (аппын store + жинхэнэ WebSocket connector ↔ obdsim): мотор ажиллаж байхад арилгахаас татгалзана, унтраалттай үед арилгана — CI-д ажиллана.
- [!] **P1-19 5 машин дээрх хүлээн авах туршилт**, crash reporting (Sentry).

## P2 — Pro (10 долоо хоног)
- [x] **P2-01 UDS клиент** (0x10/0x19/0x22/0x3E, NRC 0x78) + trace тестүүд
  *Тэмдэглэл:* `packages/core/src/uds/` — `UdsClient` (нэг ECU руу физик хаягаар): 0x19 (01/02/0A, DTC + status бит, J2012 код + failure type), 0x22 (3 хүртэл DID нэг хүсэлтэд), 0x3E (suppress), 0x10 (**write gate шаардана** — хатуу дүрэм 1; ECU-ийн P2/P2*-ийг авна). NRC 0x78 (P2*-аар хүлээнэ, нийт ≤30 сек), 0x21 (3 удаа давтана), бусад NRC → `UdsNegativeResponseError`; ≤10 хүсэлт/сек. `ElmDriver.requestTo` (ATSH/ATCRA → хүсэлт → 7DF руу буцаана; буцааж чадаагүй бол дараагийн OBD хүсэлтийн өмнө сэргээнэ; зөвхөн 11 бит CAN), `ElmUdsLink`, `TraceUdsLink`. Trace тест: `packages/core/test/uds/traces/` (ЗОХИОМОЛ). ELM link нь 0x78-ийн дараа тусад нь сонсож чадахгүй — эцсийн хариу нэг хариунд ирэхгүй бол `RESPONSE_PENDING_TIMEOUT`; бодит адаптер дээр шалгах (P0-07). 29 бит CAN-ыг дэмжээгүй. **SECURITY-REVIEW хүлээгдэж байна** (0x10-ийн gate).
- [x] **P2-02 Vehicle profile багц: schema, validator, loader, VIN/CALID match**
  *Тэмдэглэл:* `packages/vehicle-profiles/` — zod schema v1 (тоон зангилаа бүр `verified` + `evidence`; `verified: true` бол trace заавал), validator (CAN id 11/29 бит, `request` тэгш урттай hex, `actions.*.verified` → алхам бүр verified, ECU лавлагаа, давхардал, signal зөвхөн унших service, SECURITY §2-ын урьдчилсан нөхцөл, `profiles/<make>/<id>.yaml` бүтэц), `eval`-гүй томьёоны parser/evaluator ба `decodeSignal`, `matchProfile` (VIN WMI + CALID prefix, VIN-ийг буцаахгүй/логлохгүй), бичих эрхийн хаалт (`canUseForWrite`, `assertWriteEligible`, `whitelistActions` — дүрэм 7), `build:profiles` → `dist/vehicle-profiles.json`. Зөвхөн тестийн fixture — бодит профайлыг P2-03-д. Хяналтын дараа: trust давхарга whitelist/урьдчилсан нөхцөлийг өөрөө шалгана, action алхам зөвхөн 0x10/0x2F/0x30/0x31/0x3B service, verified алхамд `expect` заавал.
- [ ] P2-03 Toyota профайлууд (туршилтын загварууд) — `verified` зөвхөн trace-тэй
- [x] P2-04 Гибрид батарейн шинжилгээ (блок хүчдэл, зөрүү, SOH оноо) + UI
  *Тэмдэглэл:* `packages/core/src/hybrid/` — `analyzeHybridBattery`: блокуудын хүчдэл (median-аас зөрүү, max−min, std),
  гүйдлээр амрах/ачаалалтай нөхцөл (ачаалал эсвэл тодорхойгүй үед хил ×1.5), сул/өндөр блок, дотоод эсэргүүцэл,
  температур, SOC → олдвор (i18n түлхүүр), 0–100 эрүүл байдлын индекс (багтаамжийн SOH биш, `heuristic: true`),
  түвшин, итгэлцэл. Буруу утгыг хасаж жагсаана, 2-оос цөөн хүчинтэй блок бол `insufficient_data`; баталгаажаагүй
  профайл итгэлцлийг "дунд" хүртэл, нөхцөл тодорхойгүй/блокийн тоо зөрвөл "бага" болгоно. P2-06-д холбосон:
  `runPrePurchaseCheck`-ийн `hybridBatteryReader` (зөвхөн унших) → "hybrid_battery" алхам, профайлгүй бол "шалгаагүй —
  профайл алга". Зохиомол жишээ өгөгдөл `hybrid/demo.ts` (14 блок NiMH). Апп: Оношлогоо → "Гибрид батарей" дэлгэц
  (индекс, нөхцөл, хураангуй, блок бүрийн график, олдвор, анхааруулга); машинаас уншихад баталгаажсан профайл
  хэрэгтэй (P2-03), тиймээс одоогоор зөвхөн жишээ өгөгдлөөр. **Босгууд heuristic — OWNER-ACTIONS §4.** Утсан дээр
  шалгаагүй.
- [x] P2-05 Mode 06 декод + тайлбар — `packages/core/src/obd2/mode06.ts`: CAN (ISO 15765-4) 9 байтын бичлэг (MID, TID, Unit/Scaling ID, утга, доод/дээд хязгаар), дэмжигдсэн MID bitmap-ийн гинж, u16/s16, нэгж ба хуваарийн нэг хүснэгт (J1979 Appendix E; эргэлзээтэй мөрүүд `unverified`), pass/fail, MID/TID-ийн mn/en нэр ба тайлбар; үл мэдэгдэх/үйлдвэрлэгчийн ID `known: false`. Тэг утгатай үр дүн = "тест гүйгээгүй байж магадгүй" (heuristic). `DiagnosticSession.readMonitorTests()` — зөвхөн унших, ECU тус бүрээр, 7F/NO DATA-д тэсвэртэй. Non-CAN Mode 06-г зөвхөн түүхий байтаар хадгална. Хүснэгтийг стандарт баримт болон P0-08 trace-аар шалгах.
- [x] **P2-06 Худалдан авахын өмнөх шалгалт: урсгал, оноо, тайлан**
  *Тэмдэглэл:* `packages/core/src/prepurchase/` — `assessPrePurchase`: 7 хэсэг (DTC хадгалагдсан/хүлээгдэж буй/байнгын, MIL + PID 21, readiness, "саяхан арилгасан", модулиуд хоорондын одометр, Mode 06, гибрид батарей) → олдворууд (id, ноцтой байдал, i18n түлхүүр, нотолгоо), 0–100 оноо, түвшин (good/fair/poor/bad/insufficient_data), итгэлцэл (хамрах хүрээний жигнэсэн хувь). Уншиж чадаагүй/дэмжигдээгүй хэсэг "шалгаагүй" гэж шалтгаантайгаа жагсаагдаж итгэлцлийг бууруулна — хэзээ ч "сайн" гэж тооцогдохгүй; хадгалагдсан DTC уншигдаагүй эсвэл итгэлцэл бага бол `insufficient_data`. `checkOdometerConsistency` (PID A6 + профайлын signal; 0/хэт их утгыг хасна; 50 км эсвэл 1% хүлцэл; баталгаажаагүй эх сурвалж оролцвол critical биш major). `runPrePurchaseCheck` — зөвхөн унших (01/03/06/07/09/0A), ≤10 хүсэлт/с, алхам бүр алдаанд тэсвэртэй (`errors`), AbortSignal; шинэ `DiagnosticSession.readPidPerEcu`. Гибрид батарей P2-04 хүртэл "шалгаагүй"; профайлын одометрийн эх сурвалжийг (`OdometerReader`) P2-03-ын дараа апп-д холбоно. Апп: Оношлогоо → "Худалдан авахын өмнөх шалгалт" дэлгэц (юу шалгахыг тайлбарлана, явц, оноо, олдвор, шалгаагүй хэсэг, одометр; дэлгэцээс гарвал зогсоно), PDF тайлан одоогийн pipeline-аар (бүх текст escape, VIN анхдагчаар маскалсан), "засварчны үзлэгийг орлохгүй" анхааруулга. **Бүх жин, хасах оноо, босго нь heuristic (`heuristic: true`) — засварчны хяналт болон P0-08-ийн бодит trace-аар тохируулах (OWNER-ACTIONS §4).** Логикийн тестийг локалд vitest-ийн оронд түр shim-ээр ажиллуулсан; бүрэн lint/typecheck/test CI-д. Утсан дээр шалгаагүй.
- [x] P2-07 Backend v1: auth (OTP), vehicles, reports, sync
  *Тэмдэглэл:* `apps/backend/` — framework-гүй сервисүүд + NestJS 12-ийн нимгэн давхарга (global `AuthGuard` анхдагчаар хаалттай, zod шалгалт, 512 KiB body, stack trace-гүй алдаа). OTP: 6 оронтой CSPRNG код, зөвхөн HMAC-SHA256 (pepper, `@noble/hashes`), 5 мин, 5 оролдлого, нэг удаа, cooldown, дугаар/IP хязгаар, enumeration-гүй; дугаарыг HMAC + маскаар л хадгална. Token: opaque access/refresh, hash-аар хадгална, rotation + дахин ашиглалт илэрвэл family цуцлах. Машин (VIN = keyed hash + сүүлийн 6, JDM рам зөвшөөрнө), тайлан (VIN төст утгыг маскална, хуваалцах холбоос — hash, хугацаатай, цуцлах), sync (хувилбар, conflict, tombstone, idempotent push), экспорт ба бүртгэл устгах. Хадгалалт одоогоор зөвхөн in-memory; бодит SMS үйлчилгээ байхгүй — production-д эхлэхээс татгалзана. `prisma/schema.prisma` зөвхөн төлөвлөгөө (Postgres адаптер cloud байршлын шийдвэрийг хүлээнэ). Утгууд (OTP/rate limit, token-ийн хугацаа, хадгалах хугацаа) эзэмшигчийн шийдвэр хүлээж байна. Claude-ийн аюулгүй байдлын хяналтын засвар: VIN/рамын дугаарыг том жижиг үсгээс үл хамааран, ямар ч гүнд, гарчиг/машины нэр/тэмдэглэлд маскална; `NODE_ENV` заавал; dev SMS илгээгч зөвхөн loopback host-д (`ALLOW_DEV_SMS=1`-ээр нээнэ); OTP шалгалтын бүх алдаа нэг `invalid_code`; `maskVin` дор хаяж хагасыг нуух; логийн `level`/`message`-ийг дарж бичих боломжгүй. **SECURITY-REVIEW (хүний) хүлээгдэж байна.**
- [x] P2-08 KB + pgvector + AI service (JSON schema гаралт, аюулгүй байдлын дүрэм, eval set 50 кейс)
  *Тэмдэглэл:* `packages/diag-ai/` — KB-г вектор болгох (`hash-v1-384`, гадны үйлчилгээгүй), `MemoryVectorStore` ба `PgVectorStore` (`sql/001_kb_pgvector.sql`), zod-оор шалгадаг хүсэлт/хариуны схем, LLM-ийн гаралт JSON schema-тай. Аюулгүй байдлын дүрэм хариу бүр дээр ажиллана (загвар эсвэл KB): мэргэжлийн засвар шаардах сэдэв (тоормос, жолоо, airbag, өндөр хүчдэл, түлшний гоожилт) → "мэргэжилтэнд" + анхааруулга, хориотой зөвлөгөөг (airbag/DPF салгах, кодоо арилгаад үл тоох г.м.) хасна, KB-д байхгүй эх сурвалжийг хасна, магадлалыг хязгаарлана. LLM байхгүй/алдаа/хугацаа хэтэрвэл KB-ийн статик хариу. Anthropic адаптер (`@obda/diag-ai/anthropic`) нэмэлт; анхдагч `AI_PROVIDER=none`. `eval/cases.json` 50 кейс + `pnpm --filter @obda/diag-ai eval`. Backend: `POST /v1/ai/diagnose` (хэрэглэгч тутам цагийн хязгаар), `GET /v1/kb/dtc/:code`. Шийдвэрүүд: OWNER-ACTIONS §6. Апп: Код дэлгэрэнгүй → "AI тайлбар" дэлгэц (`apps/mobile/src/ai/`; анхдагчаар утсан дээрх KB-ийн офлайн хариу, `EXPO_PUBLIC_API_URL` + нэвтрэлтийн token байвал backend, алдаа гарвал офлайн руу буцна; VIN илгээхгүй); утсан дээр шалгаагүй.
- [x] **P2-09 Засварын инженерийн горим (олон график, CSV, QR хуваалцах)**
  *Тэмдэглэл:* Тохиргоо → "Инженерийн горим" (анхдагчаар унтраалттай; унтраахад engineering store цэвэрлэгдэнэ). Live data дэлгэцэд сонгосон бүх утга нэг цагийн тэнхлэгтэй давхарласан графикаар (мин/макс/одоогийн утга, түр зогсоох, курсор). `apps/mobile/src/engineering/`: бичлэгийн жагсаалт, дахин тоглуулах (хурд, гүйлгэх; `replay.ts` цэвэр функц), устгах (`live/sqlite-library.ts`, мөрүүдийг zod-оор шалгана); CSV экспорт (`csv.ts` — PID нэр/нэгжтэй толгой, ISO 8601 цаг + elapsed_ms, RFC 4180 escape, `= + - @` зэргээр эхэлсэн нүдийг томьёоны халдлагаас хамгаална, VIN огт орохгүй) → expo-file-system cache файл → expo-sharing. QR: офлайн `obda1:` + base64url(JSON) — DTC, хэдэн live утга, протокол, цаг, VIN-ийн зөвхөн сүүлийн 6 тэмдэгт; ≤600 тэмдэгт; zod-оор шалгадаг decoder-тэй. QR-ийг `qrcode-generator` (цэвэр JS) + react-native-skia-аар зурна — шинэ native модульгүй. Шинэ dependency: `expo-file-system`, `qrcode-generator`, `zod`. Backend (P2-07)-ийн хугацаатай линк дараа нь QR-ийг орлох/нэмэх. Логикийн тест Vitest-ээр; бүрэн lint/typecheck/test/Metro bundle CI-д. Утсан дээр шалгаагүй (график, SQLite, share sheet, QR камераар уншигдах эсэх).
- [ ] P2-10 Засварын газруудын туршилт `[!]`

## P3 — Telematics (14–16 долоо хоног)
- [!] P3-01 Dev board (ESP32 + A7670/SIM7600) дээр прототип; модемын давтамжийг Монголын сүлжээнд шалгах
- [x] P3-02 Firmware skeleton: ESP-IDF, компонентууд (`power`, `modem`, `can`, `kline`, `gnss`, `imu`, `cmd`, `crypto`, `ota`), host unit test
  *Тэмдэглэл:* `firmware/` — ESP32-S3, A/B OTA хуваалт (rollback асаалттай), `main` зөвхөн хувилбараа бичнэ (CAN/K-Line/сүлжээ эхлүүлэхгүй). Компонент бүрт hardware-гүй хэсэг: хүчдэлийн бүс, `+CSQ` parse, OBD хариуны ID ба ≤10 хүсэлт/сек хязгаар, K-Line checksum, NMEA RMC (1e-7 градус), LIS2DH12 босго, командын whitelist (`SECURITY-REVIEW`), OTA "downgrade хориглох". `crypto` нь P3-05 хүртэл fail-closed stub. Host тест: Unity + CTest, ASan/UBSan, `-Werror`; whitelist-ийг `sms-v1.json` векторуудтай тулгана. CI: `firmware-host`, `firmware-build` (ESP-IDF v5.4.1). Bench дээр шалгах утгууд ба release-ийн secure boot/flash encryption — `OWNER-ACTIONS.md`.
- [x] P3-03 Power state machine (PLAN §5.2) + гал асаалт илрүүлэх
  *Тэмдэглэл:* `components/power` — цэвэр C төлөвийн машин (`obda_power_init/update/policy`), host тест 29. Гал асаалт: цэнэглэх хүчдэл (>13.2 V) эсвэл CAN урсгал 5 сек тогтвортой → DRIVING; цэнэглэх хүчдэл (≥12.9 V), CAN, хөдөлгөөн 30 сек байхгүй → STANDBY. Хөдөлгөөн дангаараа гал асаахгүй; тодорхойгүй/алдаатай уншилт нотолгоо болохгүй, cold boot = STANDBY. Батарейн бүс 60 сек debounce (асаах үеийн уналтыг алгасна), LOW_BATT-аас гарах 12.3 V, CUTOFF-оос зөвхөн гал асаалтаар. Бодлого: модем/MQTT/телеметр/OBD хүсэлт/deep sleep, сэрэх эх үүсвэр, таймер. 6 V-оос доош → "last gasp" нэг удаа. ADC, TWAI, deep sleep-ийн IDF холболт PCB-ийн пинтэй хамт (P3-08); утгууд bench дээр — `OWNER-ACTIONS.md`.
- [x] P3-04 Modem driver: бүртгэл, APN, LTE↔2G, MQTT/TLS, SMS, RI сэрэлт
  *Тэмдэглэл:* `firmware/components/modem` — hardware-гүй цөм: sans-I/O AT engine (final код, URC, `>` prompt, MQTT raw өгөгдөл; SMS-ийн текст "OK"/URC мэт харагдсан ч data хэвээр — `SECURITY-REVIEW`), parser-ууд (+CREG/+CGREG/+CEREG, +CPIN, +COPS, +CMGR/+CMGL, +CMTI, +CSQ), лог redaction (ICCID, утас, cell ID), RI сэрэлтийн шийдвэр, backoff, холболтын state machine (LTE эхэнд → GSM fallback → LTE руу буцах hysteresis, PDP/APN, mutual TLS MQTT, power cycle). SMS-ийг түүхийгээр callback-д өгч устгана (parse/гүйцэтгэхгүй — P3-05). AT командууд нэг хүснэгтэд (SIMCom A7670 анхдагч, Quectel EG915U нэмэх боломжтой), бүгд `unverified`. ESP-IDF glue (`modem_port_idf.c`, UART/PWRKEY/RI, Kconfig placeholder пин) зөвхөн `firmware-build`-д; main одоохондоо асаахгүй. Host тест 48 (`test_modem.c`, fake модемтой). Bench шалгалт, APN, пин, модемын загвар — `OWNER-ACTIONS.md` §3.
- [x] P3-05 C хэл дээрх протоколын хэрэгжүүлэлт — `test-vectors`-оор тэнцэх (host test) `SECURITY-REVIEW`
  *Тэмдэглэл:* `firmware/components/cmd/` (SMS verify/reply, MQTT envelope, strict JSON + canonical) ба `crypto/` (mbedTLS: HMAC, HKDF, тогтмол хугацааны харьцуулалт). SMS ба reply векторууд бүгд тэнцэнэ. MQTT: mbedTLS 3.6-д Ed25519 байхгүй тул гарын үсгийг ECDSA P-256 болгосон (spec §6 дүгнэлт 10; TS, вектор, firmware зэрэг), бүх MQTT вектор firmware-ийн mbedTLS шалгагчаар тэнцэнэ. Хүний SECURITY-REVIEW, `cmd_id` cache — `OWNER-ACTIONS.md §1`.
- [~] P3-06 Backend: device provisioning, EMQX mTLS, telemetry → Timescale, alerts
  *Тэмдэглэл:* Эхний хэсэг хийгдсэн (`apps/backend/src/devices/`, `telemetry/`, `alerts/`; spec санал `docs/specs/device-provisioning.md`). Төхөөрөмжийн бүртгэл (ID, hardware rev, firmware хувилбар, төлөв), шошгон дээрх нэг удаагийн кодоор хэрэглэгч өөрийн машинд холбох (зөвхөн keyed hash, constant-time, ижил `invalid_claim`, төхөөрөмж тутам 5 буруу кодын дараа түгжээ, хэрэглэгч тутам хязгаар), байршлын тодорхой зөвшөөрөл, машин солих, unbind/шилжүүлэх (өгөгдөл устгах, key epoch +1), `/v1/devices` API (өөрийнх биш = 404). `CertificateIssuer` порт — анхдагч `none` (`503 not_configured`, production-д татгалзана). Телеметр: `TelemetryIngest` (`ingestTelemetry`/`ingestEvent`), zod schema (хүрээ, цагийн шалгалт), төхөөрөмж тутам хязгаар, in-memory `TelemetryStore`, TimescaleDB SQL (`sql/001_telemetry_timescale.sql`), сүүлийн төлөв ба хуудаслалттай хүрээний query, 90 хоногийн retention функц. Сэрэмжлүүлэг: цэвэр дүрмүүд (батарей бага/тасрах hysteresis-тэй, батарей салгасан, зогсож байхад хөдөлгөөн, шинэ DTC, хэт халалт, offline), `AlertNotifier` (анхдагч зөвхөн лог, хувийн мэдээлэлгүй). Бүртгэл устгахад төхөөрөмж чөлөөлөгдөнө. **Үлдсэн:** EMQX брокер ба тохиргоо, бодит CA, MQTT bridge, TimescaleDB/PostgreSQL адаптер ба hosting, push/SMS илгээгч, үечилсэн ажлууд (offline sweep, retention), оператор/үйлдвэрийн API, телеметрийн экспорт. Босго heuristic — OWNER-ACTIONS §6. **SECURITY-REVIEW хүлээгдэж байна.**
- [ ] P3-07 Апп: төхөөрөмж холбох (BLE provisioning), газрын зураг, сэрэмжлүүлэг
- [!] P3-08 PCB rev A (КиКад), эрчим хүчний хэмжилт, 30 хоногийн bench туршилт
- [!] P3-09 Талбайн туршилт (хот/аймаг/хөдөө)

## P4 — Удирдлага (12+ долоо хоног)
- [ ] P4-01 Command service production (P-256 KMS, аудит, rate limit)
- [ ] P4-02 Firmware whitelist + interlock-ууд (SECURITY §2) — bench дээр
- [!] P4-03 2–3 загварт body командын судалгаа (bench/trace) → `verified`
- [!] P4-04 Remote-start модулийн сонголт, суурилуулах түнш, trigger интеграц
- [ ] P4-05 Апп: алсын удирдлагын UI, биометр, SMS fallback (апп-аас шууд SMS үүсгэх)
- [!] P4-06 Гадны pentest → засвар

---

## Claude Code-д өгөх эхний prompt
```
CLAUDE.md, docs/PLAN.md, docs/SECURITY.md, docs/TASKS.md-г унш.
P0-01-ээс эхэлж P0-02, P0-03, P0-04, P0-05, P0-06 гэсэн дарааллаар ажилла.
Даалгавар бүрийн өмнө товч төлөвлөгөө гаргаж, тестээ түрүүлж бич.
Даалгавар дуусах бүрд шалгуурыг шалгаж, TASKS.md-ийн статусыг шинэчилж, commit хий.
`[!]` тэмдэгтэй даалгаврыг алгасаж, надаас юу хэрэгтэйг жагсааж хэл.
```
