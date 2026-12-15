# Машины профайлууд

Нэг файл = нэг платформ: `profiles/<make>/<id>.yaml` (жишээ нь `toyota/toyota-prius-zvw30.yaml`).
Schema болон итгэлийн дүрмийг `docs/specs/vehicle-profile.md`-ээс харна.

- Файлын нэр `id`-тэй, хавтасны нэр `make`-ийн жижиг үсгэн хувилбартай таарна (`Land Rover` → `land-rover`).
- `tx`/`rx`-ийг `0x7E0` гэж бичиж болно (YAML hex бүхэл тоо). `request`-ийг заавал хашилтад бич (`"2181"`).
- Таамаглал бүр `verified: false`. `verified: true` нь зөвхөн `evidence` дахь trace-тэй
  (`tools/simulator/traces/<make>/<id>/`).
- Шалгах, багцлах: `pnpm --filter @obda/vehicle-profiles build:profiles` → `dist/vehicle-profiles.json`.

Бодит профайлуудыг P2-03-д нэмнэ.
