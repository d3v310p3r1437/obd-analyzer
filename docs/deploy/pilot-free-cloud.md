# Pilot: үнэгүй cloud дээр байршуулах

Эхний туршилтын хэрэглэгчдэд зориулсан, төлбөргүй байршил. **Production биш**: SMS үйлчилгээ, төхөөрөмжийн CA, KMS
сонгогдоогүй тул backend `NODE_ENV=development` дээр, `PILOT_MODE=1` хамгаалалттай ажиллана. Production-д шилжихэд
`docs/OWNER-ACTIONS.md`-ийн hosting/KMS/SMS шийдвэрүүд хэвээр хэрэгтэй.

## 1. Юу хаана ажиллах

| Хэсэг | Үйлчилгээ (үнэгүй) | Тэмдэглэл |
|---|---|---|
| PostgreSQL | Supabase Free, бүс Singapore | 500 MB. 7 хоног идэвхгүй бол түр зогсоно (keep-alive §3.4). Postgres 17 дээр TimescaleDB байхгүй: `001` migration `device_telemetry`-г энгийн хүснэгтээр үүсгэнэ (багана, түлхүүр, индекс адилхан; TimescaleDB-ийн функц ашигладаг query байхгүй) |
| Backend API | Render Free web service (Docker), бүс Singapore | 0.1 CPU, 512 MB (image ~100 MB санах ойтой ажиллав). 15 минут хүсэлтгүй бол унтаж, сэрэхэд ~1 минут. Сард 750 цаг (нэг үйлчилгээнд хүрнэ) |
| Вэб/PWA | Vercel Hobby | Статик build (`apps/mobile/vercel.json`). Hobby нь арилжааны бус хэрэглээнд; төлбөр авч эхлэхэд Pro эсвэл Cloudflare Pages руу |
| MQTT (EMQX) | **Эхний шатанд байхгүй** | §5 |
| Командын гарын үсгийн түлхүүр | **Эхний шатанд байхгүй** | §5 |

Апп (вэб болон утас) API-г `https://<render-нэр>.onrender.com` хаягаар шууд дуудна; вэб өөр origin тул backend-д
`CORS_ALLOWED_ORIGINS` (яг origin, credentials-гүй) нэмэгдсэн.

## 2. Юуг орхиж байгаа (эрсдэл)

- **Нэвтрэх код SMS-ээр явахгүй.** Dev илгээгч кодыг Render-ийн лог руу бичнэ (утасны дугаар маскалсан). Эзэмшигч
  логоос кодыг уншаад туршигчид дамжуулна. Логт зөвхөн Render бүртгэлтэй хүн хандана; код 5 минутад хүчингүй.
  Хэн ч код хүсч болох ч логгүйгээр нэвтэрч чадахгүй.
- **Алсын удирдлага, SMS нөөц түлхүүр, kid sync, MQTT bridge унтраастай.** `PILOT_MODE=1` эдгээрийг асаахыг
  татгалзана.
- **Өгөгдөл гадаадад** (Singapore). 2023 оны журмаар сервер Монголд байх шаардлагатай эсэхийг хуульчаар шалгуулах
  асуудал хэвээр. Pilot-д зөвхөн зөвшөөрсөн туршигч, бодит VIN/байршил аль болох бага.
- **Унтах, зогсох:** Render унтвал эхний хүсэлт ~1 минут хүлээнэ; keep-alive үүнийг ихэнхдээ арилгана (GitHub-ийн
  хуваарь заримдаа хоцордог). Supabase 7 хоног идэвхгүй бол зогсоно (keep-alive ажиллаж байвал backend-ийн job-ууд
  DB-г байнга дууддаг).
- **Хадгалалт:** Supabase 500 MB. Телеметр одоо ирэхгүй (төхөөрөмжгүй) тул энэ шатанд хангалттай.

## 3. Таны хийх алхмууд

Бүртгэл үүсгэх, нууц утга оруулах нь таны алхам. Нууц үг, connection string-ийг энд, чатад, репод бүү бичээрэй.

### 3.1 Supabase (өгөгдлийн сан)

1. supabase.com дээр бүртгүүлээд **New project**: нэр `obda-pilot`, **Region: Southeast Asia (Singapore)**.
   Database password-ыг урт санамсаргүй үүсгээд нууц үгийн менежерт хадгална.
2. Төсөл үүсгэх цонхонд **Data API**-г унтраана (манай backend Postgres-т шууд холбогдоно; Data API асаалттай бол
   `public` хүснэгтүүд REST-ээр ил гарах эрсдэлтэй). Мартсан бол дараа нь Project Settings → Data API-аас унтраана.
3. **Database Settings → SSL Configuration**: SSL enforcement-ийг асааж, **Download certificate**-аар CA файлыг
   (`prod-ca-2021.crt` гэх мэт) татна.
4. **Connect** товч → **Session pooler** холболтын мөрийг хуулна (IPv4 дэмждэг; direct холболт үнэгүй түвшинд
   зөвхөн IPv6). Төгсгөлд нь `?sslmode=verify-full&sslrootcert=/etc/secrets/supabase-ca.crt` нэмнэ:
   `postgres://postgres.<ref>:<нууц үг>@aws-0-ap-southeast-1.pooler.supabase.com:5432/postgres?sslmode=verify-full&sslrootcert=/etc/secrets/supabase-ca.crt`
   Энэ бол `DATABASE_URL`. Нууц үгэнд `@ : / ? #` орсон бол URL-encode хийнэ.

### 3.2 Render (backend API)

1. render.com дээр GitHub бүртгэлээрээ нэвтэрч, `obd-analyzer` репод хандах эрх өгнө.
2. **New → Blueprint** → репог сонгоно. `render.yaml` уншигдаж `obda-pilot-api` үйлчилгээ (Free, Singapore, Docker)
   гарна. Асуухад: `DATABASE_URL` = §3.1.4 мөр, `CORS_ALLOWED_ORIGINS` = одоохондоо хоосон (Vercel-ийн дараа).
   `SERVER_SECRET`-ийг Render өөрөө үүсгэнэ.
3. Үйлчилгээ → **Environment → Secret Files → Add**: нэр `supabase-ca.crt`, агуулга нь §3.1.3 файлын текст.
4. **Manual Deploy**. **Logs** дээр дараах мөрүүд гарвал зөв:
   - `PILOT_MODE: free-cloud pilot ...`
   - `database migrations` ... `"withoutExtension":"001_telemetry_timescale"` (анх удаа)
   - `backend listening` ... `"pilot":true`
   `configuration refused` гарвал асуудалтай хувьсагчийн нэр (утга биш) бичигдэнэ.
5. Үйлчилгээний хаягийг (`https://obda-pilot-api.onrender.com` гэх мэт) тэмдэглэнэ.

### 3.3 Vercel (вэб/PWA)

1. Vercel → **Add New → Project** → `obd-analyzer` репо → **Root Directory: `apps/mobile`**. Framework: Other
   (`apps/mobile/vercel.json` build-ийг тодорхойлсон).
2. **Environment Variables**: `EXPO_PUBLIC_API_URL` = §3.2.5 хаяг (төгсгөлд `/`-гүй). Deploy.
3. Вэбийн хаягийг (жишээ нь `https://obda-pilot.vercel.app`) Render-ийн `CORS_ALLOWED_ORIGINS`-д яг тэр чигээр нь
   (төгсгөлд `/`-гүй) тавиад Render-ийг дахин deploy хийнэ. Өөр домэйн нэмбэл таслалаар.

### 3.4 Keep-alive (заавал биш, санал болгоно)

GitHub репо → **Settings → Secrets and variables → Actions → Variables → New repository variable**:
`PILOT_API_URL` = §3.2.5 хаяг. `.github/workflows/pilot-keepalive.yml` 10 минут тутам `/v1/me`-г дуудаж (401 хариу
хэвийн), Render-ийг сэрүүн, Supabase-ийг идэвхтэй байлгана. Хувьсагчгүй бол юу ч хийхгүй. Public репо тул Actions
минут үнэгүй; репо 60 хоног идэвхгүй бол GitHub хуваарьт ажлыг зогсоодог.

### 3.5 Шалгах

1. Вэбийн хаягийг утас эсвэл компьютерээр нээнэ → нэвтрэх → утасны дугаар.
2. Render **Logs** дээр `dev-sms` гэж хайж кодыг уншина → оруулна.
3. Машин нэмж, симулятор эсвэл ELM327-оор оношлогоо хийгээд тайлан хадгална; өөр төхөөрөмжөөс нэвтэрч sync
   ажиллаж буйг шалгана.
4. Утасны апп (Expo dev build) энэ API-г ашиглах бол build-ийн орчинд `EXPO_PUBLIC_API_URL`-ийг мөн тавина.

## 4. Хожим Монголын VPS руу шилжих

`pg_dump` → `pg_restore`. Шинэ сервер TimescaleDB-тэй бол `device_telemetry`-г hypertable болгох нь гарын ажил
(`SELECT create_hypertable('device_telemetry', 'ts', migrate_data => true);`); migration-ийн бүртгэл хоёр хувилбарыг
аль алиныг нь хүлээн зөвшөөрнө.

## 5. Дараагийн шат: төхөөрөмж ба алсын команд (таны шийдвэр)

**MQTT.** Манай firmware болон backend bridge брокерт **client certificate (mTLS)**-аар нэвтэрдэг
(`deploy/emqx/`). EMQX Cloud Serverless өөрийн client CA ачаалах (custom TLS) боломжгүй тул энэ загвараар
холбогдохгүй. Сонголт:
- **(А, санал)** EMQX open source-ийг үнэгүй VM (жишээ нь Oracle Cloud Always Free) дээр `deploy/emqx/`
  тохиргоогоор ажиллуулах: mTLS хэвээр, код өөрчлөхгүй. VM-ийн бүртгэл ихэвчлэн карт баталгаажуулалт шаарддаг.
- **(Б)** EMQX Serverless + нэр/нууц үгээр нэвтрэх: firmware болон bridge-д шинэ горим, SECURITY-REVIEW шаардана;
  төхөөрөмжийн нууц үг алдагдвал хэн ч тэр төхөөрөмж мэт холбогдох эрсдэл mTLS-ээс өндөр.
- **(В)** EMQX Dedicated Flex (төлбөртэй, mTLS дэмждэг).

**Командын гарын үсгийн түлхүүр.** `PILOT_MODE` одоо `COMMAND_SIGNER=none`-ийг шаарддаг. Төхөөрөмжтэй болоход:
- **Render Secret File дахь `local-dev` түлхүүр** (үнэгүй): код өөрчлөх шаардлагатай (`PILOT_MODE` ба production
  үүнийг татгалздаг). Алдах зүйл: түлхүүр процессын санах ойд, Render бүртгэлд хандах хэн ч эсвэл серверийн эвдрэл
  түлхүүрийг хуулж авч болно; гарын үсэг бүрийн аудит лог, экспортлох боломжгүй түлхүүр (KMS/HSM-ийн гол давуу тал)
  байхгүй; солих нь гар ажил. Зөвхөн bench төхөөрөмжид.
- **Cloud KMS** (бараг үнэгүй): Google Cloud KMS software түлхүүр сард ойролцоогоор $0.06 + ажиллагааны төлбөр,
  AWS KMS $1/сар. Түлхүүр KMS-ээс гарахгүй, аудит логтой. KMS adapter бичих шаардлагатай (одоо байхгүй).
Санал: төхөөрөмж ирэх хүртэл унтраастай байлгаж, дараа нь cloud KMS adapter бичих.
