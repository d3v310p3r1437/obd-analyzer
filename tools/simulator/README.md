# obdsim — OBD-II симулятор

Машингүйгээр хөгжүүлж, туршихад зориулсан. Хөгжүүлэлтийн үндсэн горим нь симулятор
(CLAUDE.md-ийн хатуу дүрэм 1).

| Бүрэлдэхүүн | Үүрэг |
|---|---|
| ECU загвар (`ecu.py`) | Mode 01 PID 00/05/0C/0D, Mode 03 (DTC унших), Mode 04 (DTC арилгах), Mode 09 PID 00/02 (VIN). YAML-аар тохируулна. |
| ELM327 эмулятор (`elm.py`, `tcp.py`) | TCP дээр (анхдагч `127.0.0.1:35000`): `ATZ ATE0/1 ATL0/1 ATS0/1 ATH0/1 ATSP ATDP ATDPN ATI AT@1 ATRV ATD ATWS ATSH`, OBD хүсэлт, `SEARCHING...`, `NO DATA`, `UNABLE TO CONNECT`, `CAN ERROR`, multi-frame формат. |
| CAN ECU (`vcan.py`) | ISO-TP single frame / FF+CF + flow control; python-can-ийн дурын interface дээр (Linux `vcan0`). |
| Trace replay (`trace.py`) | Бичигдсэн `> хүсэлт` / `< id хариу`-г YAML загварын оронд дахин тоглуулна. |

Эмуляцлах протоколууд: ISO 15765-4 CAN 11-бит/500k (6), ISO 9141-2 (3), ISO 14230-4 KWP 5-baud (4) ба fast init (5).
K-Line дээр `BUS INIT: ...OK/ERROR`, `48 6B <src>` / `8x F1 <src>` header + checksum, мессеж бүрт 3 DTC,
дугаарлагдсан Mode 09 мессежүүд. K-Line-ийн эх хаяг = 0x10 + 8 × (0x7E8..0x7EF-ээс гаргасан ECU-ийн дугаар).

Бодит ELM327-ийн эмуляцлаагүй онцлогууд: хоосон мөрөөр өмнөх командыг давтах, хариуны тоо заах
дагавар (`010C1`), 29-бит header, J1850.

## Суулгах

Python 3.11+.

```bash
cd tools/simulator
python -m venv .venv && . .venv/bin/activate
pip install -e '.[dev]'
pytest
```

Python суулгаагүй бол (жишээ нь Windows) Docker ашиглана:

```bash
docker run --rm -it -p 35000:35000 -v "$PWD:/src" -w /src python:3.11-slim \
  sh -c "pip install -e . && python -m obdsim --host 0.0.0.0"
```

Тестийг Docker-оор:

```bash
docker run --rm -v "$PWD:/src:ro" python:3.11-slim \
  sh -c "cp -r /src /w && cd /w && pip install -q -e '.[dev]' && pytest"
```

## Ажиллуулах

```bash
python -m obdsim                                   # ELM327, 127.0.0.1:35000
python -m obdsim --config my-car.yaml              # өөрийн машины тохиргоо
python -m obdsim --config obdsim/configs/kline-kwp.yaml --elm-port 35001   # K-Line (KWP) машин
python -m obdsim --host 0.0.0.0 --ws-port 35080      # + WebSocket (мобайл аппын симулятор горим)
python -m obdsim --trace traces/example/synthetic-basic.log
python -m obdsim --can vcan0                       # ELM TCP + vcan0 дээр ECU
python -m obdsim --can vcan0 --no-elm              # зөвхөн vcan0 дээр ECU
```

Шалгах:

```text
$ nc localhost 35000
ATZ
ELM327 v1.5
>
```

## Машины тохиргоо (YAML)

Жишээ: `obdsim/configs/default.yaml` (бүх утга нь зохиомол туршилтын өгөгдөл).

- `vehicle.ignition` — `false` бол OBD хүсэлт `UNABLE TO CONNECT` / `CAN ERROR` буцаана.
- `vehicle.battery_voltage` — `ATRV`-ийн хариу.
- `vehicle.protocol` — 6 (CAN, анхдагч), 3, 4, 5 (K-Line). Жишээ: `obdsim/configs/kline-kwp.yaml`.

Бэлэн тохиргоонууд: `default.yaml` (мотор ажиллаж байгаа), `kline-kwp.yaml` (K-Line), `engine-off.yaml`
(гал асаалттай, мотор унтраалттай — DTC арилгах туршилтад).

## Симуляторыг таних (`AT#OBDSIM`)

obdsim нь `AT#OBDSIM` командад `OBDSIM v0.1` гэж хариулна; бодит ELM327 `?` буцаана. Апп энэ
handshake амжилттай бол л холболтыг "симулятор" гэж үзэж, DTC арилгах туршилтыг `EXPO_PUBLIC_OBDA_LIVE`-гүйгээр
зөвшөөрнө. Бодит Wi-Fi адаптер ч TCP 35000 дээр ажилладаг тул ердийн TCP холболтыг бодит машин гэж үзнэ.
- `ecus[]` — ECU бүрт `name`, `tx`, `rx`, `vin`, `pids` (`engine_coolant_temp_c`, `engine_rpm`,
  `vehicle_speed_kph`), `dtcs`.

## Trace формат (v1)

```text
# тайлбар
> 01 0C              хүсэлт (hex)
< 7E8 41 0C 1A F8    хариу: CAN id + ISO-TP payload
```

- Нэг хүсэлтэд олон `<` мөр байж болно (олон ECU).
- `<` мөргүй хүсэлт = хариугүй (`NO DATA`).
- Ижил хүсэлт олон удаа бичигдсэн бол дарааллаар нь буцааж, төгсгөлд хүрээд эхнээс нь давтана.

Бодит машины бичлэгийг `traces/<make>/<profile-id>/`-д хадгална (`docs/specs/vehicle-profile.md`).
`traces/example/` нь **зохиомол** бөгөөд зөвхөн форматыг харуулна.

## Linux `vcan` тохиргоо

```bash
sudo apt install can-utils
sudo modprobe vcan
sudo ip link add dev vcan0 type vcan
sudo ip link set up vcan0
python -m obdsim --can vcan0 --no-elm &
cansend vcan0 7DF#02010C0000000000
candump vcan0          # 7E8 [8] 04 41 0C 1A F8 AA AA AA
```

Cloud/CI kernel дээр `modprobe vcan` алдаа өгвөл эхлээд
`sudo apt install linux-modules-extra-$(uname -r)` хийнэ.

## WSL2

WSL2-ийн стандарт kernel болон Docker Desktop-ийн kernel-д `vcan` модуль байхгүй байж болно.
`sudo modprobe vcan` эсвэл `ip link add ... type vcan` нь "Unknown device type" алдаа өгвөл:

1. Зөвхөн TCP ELM327 эмуляторыг ашиглах — kernel модуль шаардахгүй бөгөөд апп, CLI-ийн ажилд хангалттай.
2. Эсвэл `CONFIG_CAN=m`, `CONFIG_CAN_VCAN=m` тохиргоотой WSL kernel-ийг өөрөө build хийх
   (Microsoft `WSL2-Linux-Kernel` репо, `make menuconfig`), `%UserProfile%\.wslconfig`-д
   `[wsl2] kernel=C:\\path\\to\\bzImage` гэж зааж, `wsl --shutdown` хийнэ.

Тестүүд python-can-ийн процесс доторх `virtual` bus дээр үргэлж ажиллана;
`test_socketcan_vcan0` нь зөвхөн `vcan0` байгаа үед ажиллана.
