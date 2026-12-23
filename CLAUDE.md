# CLAUDE.md — OBD Assistant

Энэ файлыг Claude Code сесс бүрийн эхэнд уншина. Дэлгэрэнгүйг `docs/` хавтсаас харна.

## Төслийн товч
Автомашины OBD портоор ECU-тэй харилцаж оношлогоо хийх, алдааны шалтгаан болон засах аргыг
Монгол хэлээр тайлбарлах, мөн SIM-тэй telematics төхөөрөмжөөр (LTE + 2G fallback, SMS нөөц суваг)
дэмжигдсэн машинуудыг алсаас удирдах систем. Хэрэглэгчид: машин эзэмшигч, жолооч, засварын инженер, флот.

## Заавал унших баримтууд
| Файл | Хэзээ |
|---|---|
| `docs/PLAN.md` | Архитектур, стек, үе шатууд — шинэ модуль эхлэхээс өмнө |
| `docs/TASKS.md` | Одоогийн даалгавар, хүлээн авах шалгуур — даалгавар бүрийн өмнө |
| `docs/SECURITY.md` | Аюулгүй байдлын хатуу дүрэм — firmware, команд, түлхүүртэй холбоотой бүх ажлын өмнө |
| `docs/OWNER-ACTIONS.md` | Эзэмшигчээс хүлээгдэж буй шийдвэр/хяналт — шинэ зүйл гарвал энд нэм |
| `docs/specs/command-protocol.md` | Алсын командын протокол (MQTT + SMS) |
| `docs/specs/access-control.md` | Хэрэглэгчийн үүрэг, эрх, машин хуваалцах |
| `docs/specs/vehicle-profile.md` | Машины профайлын schema |
| `docs/specs/dtc-kb.md` | DTC мэдлэгийн сангийн агуулгын заавар |
| `docs/specs/remote-start-module.md` | Асаах модуль (Directed, Compustar, StarLine), OBD-гүй машин, механик хайрцаг |

## Monorepo бүтэц
```
apps/mobile            React Native (Expo dev build), TypeScript
apps/backend           NestJS, PostgreSQL + TimescaleDB (Prisma), EMQX
packages/core          OBD/UDS протоколын цэвэр TS сан (I/O-гүй)
packages/protocol      Алсын командын протокол (TS): sign/verify, SMS encode/decode
packages/vehicle-profiles  YAML профайлууд + zod schema + validator
packages/dtc-kb        Алдааны кодын мэдлэгийн сан (mn/en)
firmware/              ESP-IDF v5.x (C), ESP32-S3
tools/simulator        Python: vcan ECU эмулятор, ELM327 эмулятор, trace replay
docs/specs/test-vectors  Бүх хэлэнд хуваалцах golden test vector-ууд (JSON)
```

## Командууд
```
pnpm install
pnpm -w lint && pnpm -w typecheck && pnpm -w test     # TS бүх багц
pnpm --filter @obda/core test                          # нэг багц
cd firmware && idf.py build                            # firmware build
cd firmware/test/host && cmake -B build && cmake --build build && ctest --test-dir build   # host unit tests
cd tools/simulator && python -m obdsim --trace traces/<file>.log   # симулятор
cd tools/simulator && python -m obdsim                 # ELM327 эмулятор, tcp://127.0.0.1:35000
cd tools/simulator && pip install -e '.[dev]' && pytest   # симуляторын тест (Python байхгүй бол README-ийн Docker заавар)
pnpm --filter @obda/dtc-kb build:kb                    # DTC мэдлэгийн сан: data/**/*.yaml шалгаад dist/ JSON + SQL
pnpm --filter @obda/vehicle-profiles build:profiles   # машины профайл: profiles/**/*.yaml шалгаад dist/vehicle-profiles.json
pnpm --filter @obda/vehicle-profiles build:profiles:c # firmware C хүснэгт: firmware/profiles/ (verified л); --check = хуучирсан эсэх
pnpm --filter @obda/mobile start                       # мобайл апп (Expo dev server); bundle:check = Metro Android bundle
pnpm --filter @obda/mobile web                         # вэб хувилбар (dev); build:web = PWA статик файл apps/mobile/dist-web/
pnpm --filter @obda/cli obda vin                       # CLI (зөвхөн унших): vin | dtc | pid 0C, --host/--port/--json
NODE_ENV=development pnpm --filter @obda/backend start  # backend API v1 (dev: in-memory, SMS код консолд), http://127.0.0.1:3000
DATABASE_URL=postgres://... pnpm --filter @obda/backend db:migrate  # backend: TimescaleDB migration (apps/backend/sql/)
OBDSIM_PORT=35000 OBDSIM_KLINE_PORT=35001 OBDSIM_WS_PORT=35080 OBDSIM_ENGINE_OFF_WS_PORT=35082 pnpm -w test   # obdsim ажиллаж байхад end-to-end тест (CI-ийн ci.yml-ийг харна уу)
docker build -f deploy/backend/Dockerfile -t obda-backend .   # backend image (pilot: docs/deploy/pilot-free-cloud.md)
```
Шинэ командыг нэмсэн бол энэ хэсгийг шинэчил.

## ХАТУУ ДҮРЭМ (зөрчихийг хориглоно)
1. **Бодит машин руу бичих үйлдэл** (DTC арилгах, UDS 0x2E/0x2F/0x31/0x27/0x10, body команд) нь
   зөвхөн `OBDA_LIVE=1` орчны хувьсагч болон тусдаа баталгаажуулалттай үед явна. Үндсэн горим = симулятор.
2. Firmware **cloud/SMS-ээс ирсэн түүхий CAN фрейм, дурын UDS хүсэлт гүйцэтгэхгүй**. Зөвхөн
   `docs/specs/command-protocol.md` дахь whitelist командууд, профайлд тодорхойлсон дарааллаар.
3. Хөдөлгөөнтэй үед (хурд > 0 эсвэл тодорхойгүй) body/асаах/унтраах командыг **татгалзана**.
   Тодорхойгүй төлөв = аюултай гэж үзнэ (fail-safe).
4. Гал унтраалттай үед OBD хүсэлт илгээж ECU-г сэрээхгүй (батарей суулгана). Үл хамаарал: профайлд
   `wake` тодорхойлсон, баталгаажсан body команд.
5. Криптографийн кодыг өөрөө зохиохгүй: TS-д `@noble/hashes`, `@noble/curves`; firmware-д mbedTLS / PSA.
   Бүх хэрэгжүүлэлт `docs/specs/test-vectors/`-ийн вектороор тэнцэх ёстой.
6. Нууц түлхүүр, SIM ICCID, VIN-ийг лог руу бичихгүй (VIN-ийг сүүлийн 6 тэмдэгтээр маскална).
7. `verified: false` профайлын өгөгдлийг бичих үйлдэлд ашиглахгүй — зөвхөн унших.
8. Security-тэй холбоотой файл (`packages/protocol`, `firmware/main/cmd_*`, `firmware/main/crypto*`,
   whitelist) өөрчлөгдвөл PR тайлбарт `SECURITY-REVIEW` гэж тэмдэглэж, хүний хяналт хүс.

## Кодын дүрэм
- TypeScript `strict`, `any` хориглоно; гадаад өгөгдлийг zod-оор шалгана.
- `packages/core` нь цэвэр функц: транспорт (BLE, serial, socket) нь interface-ээр орно.
- Байт боловсруулалт: `Uint8Array`, hex тусгай туслах функцээр. Buffer (Node) ашиглахгүй — RN-д ажиллах ёстой.
- Тест: Vitest (TS), Unity/CMake (firmware host), pytest (tools). Бодит машинаас бичсэн trace-ийг
  `tools/simulator/traces/`-д хадгалж golden тест болгоно.
- Код, identifier, commit англиар; UI текст i18n файлд (`mn` үндсэн, `en` хоёрдогч).
- Commit: Conventional Commits (`feat(core): ...`).

## Ажлын урсгал
1. `docs/TASKS.md`-с даалгаврыг уншиж, хамааралтай spec-ийг унш.
2. Том даалгаврыг эхлээд төлөвлөж (plan), дараа нь **тестээ түрүүлж** бич.
3. Хэрэгжүүл → `lint/typecheck/test` бүгд ногоон → TASKS.md-д статусыг шинэчил.
4. Spec-тэй зөрчилдөх шаардлага гарвал кодыг биш, эхлээд spec-ийг өөрчлөх санал гарга.
5. Машины талаар таамаглал (ECU хаяг, DID, томьёо) гаргасан бол `verified: false` гэж тэмдэглэ.

## Дууссаны тодорхойлолт (DoD)
- Хүлээн авах шалгуур бүгд биелсэн, тест ногоон, шинэ public API баримтжсан.
- Аюулгүй байдлын дүрэм зөрчөөгүй, шаардлагатай бол `SECURITY-REVIEW` тэмдэглэсэн.
