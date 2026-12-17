# OBD Assistant (obd-analyzer)

Автомашины OBD портоор ECU-тэй харилцаж оношлогоо хийх, алдааны шалтгаан болон засах аргыг
Монгол хэлээр тайлбарлах, мөн SIM-тэй telematics төхөөрөмжөөр дэмжигдсэн машинуудыг алсаас
аюулгүй удирдах систем.

Хэрэглэгчид: машин эзэмшигч, жолооч, засварын инженер, флот.

> **Төлөв:** P0 (суурь) үе шат дууссан. Одоо P1 — MVP оношлогч хөгжүүлэгдэж байна.
> Бодит машин руу бичих үйлдэл анхдагчаар хаалттай; хөгжүүлэлт симулятор дээр явагдана.

## Баримт бичиг

| Файл | Агуулга |
|---|---|
| [docs/PLAN.md](docs/PLAN.md) | Архитектур, стек, hardware, үе шатууд |
| [docs/TASKS.md](docs/TASKS.md) | Даалгаврын жагсаалт ба хүлээн авах шалгуур |
| [docs/SECURITY.md](docs/SECURITY.md) | Аюулгүй байдлын хатуу дүрэм |
| [docs/OWNER-ACTIONS.md](docs/OWNER-ACTIONS.md) | Эзэмшигчээс шаардлагатай шийдвэр, хяналт, худалдан авалт |
| [docs/specs/command-protocol.md](docs/specs/command-protocol.md) | Алсын командын протокол (MQTT + SMS) |
| [docs/specs/vehicle-profile.md](docs/specs/vehicle-profile.md) | Машины профайлын schema |
| [docs/specs/test-vectors/](docs/specs/test-vectors/) | TS ба C хэрэгжүүлэлтийн нийтлэг golden вектор |
| [CLAUDE.md](CLAUDE.md) | Claude Code-д зориулсан ажлын дүрэм |

## Бүтэц

```
apps/mobile                React Native (Expo) апп — P1-11-ээс эхэлнэ
apps/backend               NestJS backend — P2-07-оос эхэлнэ
packages/core              OBD/UDS протоколын цэвэр TS сан (I/O-гүй): bytes, transport, ...
packages/core-node         Node-д зориулсан транспорт (TCP)
packages/protocol          Алсын командын протокол: SMS HMAC, MQTT ECDSA P-256
packages/vehicle-profiles  Машины профайлууд (YAML + zod)
packages/dtc-kb            Алдааны кодын мэдлэгийн сан (mn/en)
tools/cli                  `obda` CLI — симулятор/адаптераас унших
tools/simulator            Python симулятор: ECU, ELM327 эмулятор, trace replay
```

## Эхлэх

Шаардлага: Node.js ≥ 22, pnpm 11, Python 3.11 (эсвэл Docker).

```bash
pnpm install
pnpm -w lint && pnpm -w typecheck && pnpm -w test
```

Симулятор асааж, CLI-аар унших:

```bash
cd tools/simulator && pip install -e . && python -m obdsim     # tcp://127.0.0.1:35000
pnpm --filter @obda/cli obda vin                                # 7E8  1D4GP00R55B123456
pnpm --filter @obda/cli obda dtc                                # 7E8  P0301 P0420
pnpm --filter @obda/cli obda pid 0C                             # 7E8  Хөдөлгүүрийн эргэлт: 1726 эрг/мин
```

Python суулгаагүй бол Docker ашиглана — [tools/simulator/README.md](tools/simulator/README.md).

Симулятор ажиллаж байхад end-to-end тестүүдийг оруулж ажиллуулах:

```bash
OBDSIM_PORT=35000 pnpm -w test
```

## Аюулгүй байдал

- Бодит машин руу бичих үйлдэл (DTC арилгах, UDS бичих команд, body команд) зөвхөн `OBDA_LIVE=1`
  болон тусдаа баталгаажуулалттай үед явна. `obda` CLI зөвхөн уншина.
- Firmware нь cloud/SMS-ээс ирсэн түүхий CAN фрейм, дурын UDS хүсэлт гүйцэтгэхгүй — зөвхөн whitelist команд.
- Криптограф: TS-д `@noble/hashes`, `@noble/curves`; бүх хэрэгжүүлэлт golden вектороор тэнцэнэ.
- `packages/protocol`, firmware-ийн команд/крипто файлд өөрчлөлт орвол `SECURITY-REVIEW` шаардлагатай.

Дэлгэрэнгүй: [docs/SECURITY.md](docs/SECURITY.md).

## Хөгжүүлэлтийн дүрэм

- TypeScript `strict`, `any` хориглоно; гадаад өгөгдлийг zod-оор шалгана.
- Тестийг түрүүлж бичнэ (Vitest, pytest, Unity/CMake).
- Код, identifier, commit англиар (Conventional Commits); баримт бичиг, UI текст Монголоор.
