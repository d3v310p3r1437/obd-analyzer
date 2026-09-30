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
