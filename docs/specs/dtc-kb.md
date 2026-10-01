# DTC мэдлэгийн сангийн агуулгын заавар

Байршил: `packages/dtc-kb/data/<үсэг>/<бүлэг>.yaml` (жишээ нь `data/P/P03xx.yaml`). Файл бүр нь
кодын жагсаалт. Schema: `packages/dtc-kb/src/schema.ts`. Шалгах ба build:

```bash
pnpm --filter @obda/dtc-kb test        # schema + агуулгын дүрэм
pnpm --filter @obda/dtc-kb build:kb    # dist/dtc-kb.json, dist/dtc-kb.sql
```

## Талбарууд

| Талбар | Утга |
|---|---|
| `code` | `P0301` хэлбэр (P/C/B/U + 4 тэмдэгт) |
| `system` | `powertrain` / `chassis` / `body` / `network` — кодын үсэгтэй тохирно |
| `title`, `description` | `mn` заавал, `en` сонголттой |
| `severity` | 0 мэдээлэл · 1 бага · 2 дунд (удахгүй засах) · 3 ноцтой |
| `drive_ok` | `yes` хэвийн явж болно · `caution` болгоомжтой, ойрхон · `no` явахгүй |
| `safety_topic` | `brakes` / `airbag` / `high_voltage` / `fuel` / `steering` — байвал `professional_required: true` заавал |
| `common_causes[]` | `likelihood`: high → medium → low дарааллаар |
| `checks[]` | `difficulty`: easy → medium → hard дарааллаар; `tools`-д шаардлагатай багаж |
| `make_overrides` | Үйлдвэрлэгчээр (жишээ нь `toyota`) өөр байх талбарууд |
| `sources[]` | Хаанаас шалгасныг заавал бичнэ |
| `review` | `draft` эсвэл `reviewed` (+ `reviewer`, `date`) |

## Дүрэм

1. **Гадаад эх сурвалжаас шууд хуулахгүй.** Өөрийн үгээр бичиж, эх сурвалжийг `sources`-д тэмдэглэнэ.
2. `severity: 3` бол `drive_ok: "yes"` байж болохгүй.
3. Тоормос, airbag, өндөр хүчдэл, түлшний систем → `professional_required: true`
   (апп "мэргэжлийн засварчинд хандах" анхааруулга харуулна).
4. YAML-д таслал агуулсан текстийг давхар хашилтанд бичнэ: `{ mn: "А, Б шалгах" }`.
5. Засварчин хянасны дараа л `review.status: reviewed` болгоно (P1-10).
