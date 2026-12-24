# Машины профайлын schema v1

Нэг файл = нэг платформ (загвар + оны хүрээ). Байршил: `packages/vehicle-profiles/profiles/<make>/<id>.yaml`.

## Итгэлийн дүрэм
- Тоон утга бүхий зангилаа бүр `verified` (bool) болон `evidence` (trace ID-ийн жагсаалт)-тэй байна.
- `verified: false` → зөвхөн унших үйлдэлд ашиглана, UI-д "туршилтын" гэж харуулна.
- `actions` доторх алхам бүр `verified: true` байж гэмээнэ firmware whitelist-д орно.
- Trace-ууд `tools/simulator/traces/<make>/<id>/`-д хадгалагдана.

## Жишээ (утгууд нь ЖИШЭЭ — бодит trace-ээр баталгаажуулах шаардлагатай)
```yaml
id: toyota-prius-zvw30
make: Toyota
models: [Prius]
years: [2009, 2015]
markets: [JDM, US, EU]
match:
  vin_wmi: [JTD, JTN]          # жишээ
  calid_prefix: []
bus:
  obd_protocol: ISO15765_11_500
  can_fd: false
  secure_gateway: false
ecus:
  - name: engine
    tx: 0x7E0
    rx: 0x7E8
    protocol: UDS
    verified: false
    evidence: []
  - name: hybrid_battery
    tx: 0x7E3                  # жишээ
    rx: 0x7EB
    protocol: TOYOTA_21
    verified: false
    evidence: []
signals:
  - id: hv_block_voltages
    ecu: hybrid_battery
    request: "2181"            # жишээ
    decode: { type: array_u16be, offset: 2, count: 14, scale: 0.01, unit: V }
    verified: false
    evidence: []
actions:                        # T3 — зөвхөн verified алхмууд whitelist-д орно
  LOCK:
    wake: { method: none }
    preconditions: [speed_zero]
    steps: []
    verified: false
features:
  hybrid_battery_health: true
  mode06: true
```

## Validator (zod) шаардлагууд
- `tx`/`rx` 11 бит (≤0x7FF) эсвэл 29 бит; `request` нь hex тэгш урттай байна.
- `actions.*.verified: true` бол `steps` хоосон биш бөгөөд алхам бүр `verified: true` байна.
- `decode.type` нь дэмжигдсэн жагсаалтад багтана: `u8, u16be, s16be, u32be, bits, array_u16be, formula`.
- `formula` нь зөвхөн аюулгүй илэрхийлэл (A,B,C,D, + − × ÷, хаалт) байна — `eval` хэрэглэхгүй.

## Талбаруудын дэлгэрэнгүй (P2-02-оор хэрэгжсэн, `packages/vehicle-profiles/src/schema.ts`)
- `decode`: `offset` нь хариуны эхний байтаас (response SID орно) тоологдоно. `u8/u16be/s16be/u32be/array_u16be`:
  `value = raw × scale + bias` (`scale`, `bias`, `unit` заавал биш). `bits`: `bit` (0 = LSB), `length` (анхдагч 1,
  `bit + length ≤ 8`). `formula`: `expr` (жишээ `"(A*256+B)/4"`), A = `payload[offset]`, B = дараагийн байт гэх мэт.
- `signals[].request` нь зөвхөн унших service байна: 01, 02, 06, 09, 1A, 21, 22.
- `ecus[].protocol`: `OBD2 | UDS | KWP2000 | TOYOTA_21`; `bus.obd_protocol`: `ISO15765_{11,29}_{500,250}`,
  `ISO14230_FAST`, `ISO14230_5BAUD`, `ISO9141_2`, `SAE_J1850_PWM`, `SAE_J1850_VPW`. Нэг ECU-ийн `tx`/`rx` хоёулаа 11
  эсвэл хоёулаа 29 бит.
- `actions`-ийн түлхүүр нь `command-protocol.md §1`-ийн команд (`LOCK`, `UNLOCK`, `MIRROR_FOLD`, `MIRROR_UNFOLD`,
  `ENGINE_START`, `ENGINE_STOP`). `wake`: `{ method: none }` эсвэл `{ method: can_frame, id, data (≤ 8 байт), verified,
  evidence }`. `steps[]`: `{ ecu, request, expect?, delay_ms?, verified, evidence }`.
- `steps[].request`-ийн эхний байт (service) зөвхөн зөвшөөрөгдсөн жагсаалтаас байна (`ACTION_SERVICES`): UDS `2F`
  (IOControlByIdentifier, ≥ 4 байт), UDS `31` (RoutineControl, ≥ 4 байт), KWP `30` (IOControlByLocalIdentifier,
  ≥ 3 байт), KWP `3B` (WriteDataByLocalIdentifier, ≥ 3 байт), `10` (session солих, ≥ 2 байт). Бусад service (`11`
  reset, `14` DTC арилгах, `27` security access, `34`/`36` download, `3D` санах ой руу бичих г.м.) → `step_service`
  алдаа. Identifier-гүй богино хүсэлт (жишээ нь ганц `2F`) → `step_request` алдаа. UDS `31`-ийн routine `FF00`
  (eraseMemory), `FF01` (checkProgrammingDependencies) → `step_service` (2026-12-24, firmware ч татгалзана).
- `2F`-ээр гаралт авсан алхам (control option ≠ `00`) нь мөн үйлдлийн дараагийн алхмаар ижил ECU-д ижил DID-ийг
  `2F <DID> 00` (returnControlToECU)-оор буцаах ёстой → эс бөгөөс `io_control_not_returned` (firmware `PROFILE_INVALID`;
  алдааны дараа firmware энэ буцаах алхмыг ч илгээнэ).
- `verified: true` алхам (эсвэл `verified: true` үйлдлийн алхам) заавал `expect` (хүлээгдэж буй эерэг хариуны эхлэл)
  агуулна → эс бөгөөс `missing_expect` алдаа.
- `preconditions` (SECURITY §2): `speed_zero`, `engine_off_or_ignition_off`, `gear_park`, `doors_closed`, `hood_closed`,
  `battery_ok`, `garage_warning_ack`, `remote_started`. Команд бүрийн заавал байх доод хэмжээг validator шалгана.
- Бичих үйлдэлд: үйлдэл, алхам бүр, алхмын ECU, `wake` frame бүгд `verified: true` байна (`canUseForWrite`).
  Бичих шалгуур (`actionWriteEligibility`, `whitelistActions`) validator ажилласан эсэхээс үл хамааран командын нэр
  (`ACTION_NAMES`), SECURITY §2-ын заавал нөхцөл, алхмын service-ийн жагсаалт, алхам бүрийн `expect`-ийг дахин
  шалгана (defense in depth).

## C гаралт (firmware) — `build:profiles:c`
- `pnpm --filter @obda/vehicle-profiles build:profiles:c` нь YAML-ийг (validator + бичих хаалт) шалгаад
  `firmware/profiles/obda_profiles.{h,c}`-г бичнэ (`obda_profile.h`-ийн `obda_profile_t` хүснэгт). Файлууд commit
  хийгдэнэ, "GENERATED FILE - DO NOT EDIT" ба эх YAML-ийн sha256 (= `dist/vehicle-profiles.json`-ийн `content-<hash>`
  хувилбарын бүтэн хэлбэр) толгойд бичигдэнэ. Гаралт тогтмол: профайл id-аар, action `ACTION_NAMES`-ийн дарааллаар, цаг
  хугацаагүй. `--check` (багцын `test`-д орсон) нь commit хийсэн файл YAML-тай таарахгүй бол CI-г унагана.
- Зөвхөн төхөөрөмж ашиглаж болох өгөгдөл гарна (хатуу дүрэм 7): verified ECU; `actionWriteEligibility`-г давсан
  action; interlock signal. Unverified зүйл гаралтад огт орохгүй (`.c` файлын сэтгэгдэлд шалтгаантай жагсана).
- Verified action-ийг firmware (`obda_cmd_plan_build`) дахин шалгадаг бүх дүрмээр генератор урьдчилан шалгана:
  1–8 алхам (`OBDA_PLAN_MAX_STEPS`), request/expect ≤ 64 байт, `delay_ms` ≤ 10000, CAN id-ийн өргөн (`tx` > 0x7FF = 29
  бит), `tx ≠ rx`, `0x10` зөвхөн `01/03/81/83` (2 байт). Verified мөртлөө firmware татгалзах өгөгдөл = **build алдаа**.
  ECU ≤ 255, WMI/CALID ≤ 255 тус бүр.
- Interlock signal-ын тогтсон нэр (санал, SECURITY-REVIEW): `gear_park`, `hood_closed`, `doors_closed`, `ignition_on` —
  `bits` урт 1, 1 = нэрлэсэн төлөв (P, хаалттай, асаалттай); `vehicle_speed` — `u8`, км/ц, scale/bias-гүй; `locked` —
  `bits` урт 1, 1 = түгжээтэй (зөвхөн STATUS-ийн `locked`, interlock-д хэзээ ч ордоггүй, capability асаахгүй). Signal ба
  түүний ECU хоёулаа verified бол л гарна; `gear_park` → `OBDA_PROFILE_CAP_GEAR`, `hood_closed` → `OBDA_PROFILE_CAP_HOOD`.
  Бусад signal C-д орохгүй.
- `obda_profile.h`-д талбаргүй зүйл (WMI/CALID match, профайлын sha256, interlock signal) нь
  `firmware/profiles/include/obda_profile_set.h`-ийн `obda_profile_entry_t`-д. Бүтэн VIN хэзээ ч бичигдэхгүй.
- Тестийн багц: `test/fixtures/c-gen/` → `firmware/profiles/test/obda_profiles_fixture.{h,c}` (зохиомол утга, зөвхөн
  host тест `test_profiles_gen`). `firmware/profiles/` нь ESP-IDF component (`EXTRA_COMPONENT_DIRS`); төхөөрөмж
  профайлаа гал асаалттай үед Mode 09 VIN WMI/CALID-аар сонгож, signal-ыг уншиж `obda_il_vehicle_t`-д бөглөнө
  (`firmware/components/vehicle`, `obda_vstate.h`, `obda_vident.h`). Signal бүр одоохондоо хүсэлтээр уншигдана: schema-д
  broadcast (зөвхөн сонсох) signal байхгүй — нэмэх санал (OWNER-ACTIONS §1 "P4-02 машины төлөвийн feed"). Хийгдээгүй:
  broadcast signal, урвуу бит/өөр decode-ийн дэмжлэг, эдгээр талбарыг `obda_profile.h` руу шилжүүлэх.
