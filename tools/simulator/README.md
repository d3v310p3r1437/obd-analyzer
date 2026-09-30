# obdsim — OBD-II simulator

Develop and test without a car. The default mode is the simulator (see CLAUDE.md hard rule 1).

| Component | What it does |
|---|---|
| ECU model (`ecu.py`) | Mode 01 PID 00/05/0C/0D, Mode 03 (read DTC), Mode 04 (clear DTC), Mode 09 PID 00/02 (VIN). Configured with YAML. |
| ELM327 emulator (`elm.py`, `tcp.py`) | Over TCP (default `127.0.0.1:35000`): `ATZ ATE0/1 ATL0/1 ATS0/1 ATH0/1 ATSP ATDP ATDPN ATI AT@1 ATRV ATD ATWS ATSH`, OBD requests, `SEARCHING...`, `NO DATA`, `UNABLE TO CONNECT`, `CAN ERROR`, multi-frame layout. |
| CAN ECU (`vcan.py`) | ISO-TP single frame / FF+CF + flow control, on any python-can interface (Linux `vcan0`). |
| Trace replay (`trace.py`) | Replays recorded `> request` / `< id response` exchanges in place of the YAML model. |

Only ISO 15765-4 CAN 11-bit/500k (protocol 6) is emulated for now.

## Install

Python 3.11+.

```bash
cd tools/simulator
python -m venv .venv && . .venv/bin/activate
pip install -e '.[dev]'
pytest
```

With no local Python (e.g. Windows), use Docker:

```bash
docker run --rm -it -p 35000:35000 -v "$PWD:/src" -w /src python:3.11-slim \
  sh -c "pip install -e . && python -m obdsim --host 0.0.0.0"
```

## Run

```bash
python -m obdsim                                   # ELM327 on 127.0.0.1:35000
python -m obdsim --config my-car.yaml              # your own vehicle config
python -m obdsim --trace traces/example/synthetic-basic.log
python -m obdsim --can vcan0                       # ELM TCP + ECU on vcan0
python -m obdsim --can vcan0 --no-elm              # ECU on vcan0 only
```

Check it:

```text
$ nc localhost 35000
ATZ
ELM327 v1.5
>
```

## Vehicle config (YAML)

See `obdsim/configs/default.yaml`. The `vehicle` block holds `ignition` (with `false`, OBD requests
return `UNABLE TO CONNECT`/`CAN ERROR`) and `battery_voltage` (`ATRV`). Every ECU in `ecus[]` has
`name`, `tx`, `rx`, `vin`, `pids` (`engine_coolant_temp_c`, `engine_rpm`, `vehicle_speed_kph`) and `dtcs`.

## Trace format (v1)

```text
# comment
> 01 0C              request (hex)
< 7E8 41 0C 1A F8    response: CAN id + ISO-TP payload
```

Store real recordings under `traces/<make>/<profile-id>/` (see `docs/specs/vehicle-profile.md`).
`traces/example/` is **synthetic** and only documents the format.

## Linux `vcan` setup

```bash
sudo apt install can-utils
sudo modprobe vcan
sudo ip link add dev vcan0 type vcan
sudo ip link set up vcan0
python -m obdsim --can vcan0 --no-elm &
cansend vcan0 7DF#02010C0000000000
candump vcan0          # 7E8 [8] 04 41 0C 1A F8 AA AA AA
```

On a cloud/CI kernel where `modprobe vcan` fails, run `sudo apt install linux-modules-extra-$(uname -r)` first.

## WSL2

The stock WSL2 kernel (and the Docker Desktop kernel) may not ship the `vcan` module; if
`sudo modprobe vcan` or `ip link add ... type vcan` fails with "Unknown device type":

1. Use the TCP ELM327 emulator only (needs no kernel module) — enough for the app and CLI work.
2. Or build a custom WSL kernel with `CONFIG_CAN=m`, `CONFIG_CAN_VCAN=m` (Microsoft
   `WSL2-Linux-Kernel` repo, `make menuconfig`), and point `%UserProfile%\.wslconfig` at it with
   `[wsl2] kernel=C:\\path\\to\\bzImage`, then `wsl --shutdown`.

The tests always run on python-can's in-process `virtual` bus; `test_socketcan_vcan0` only runs
when `vcan0` exists.
