# OBD Туслах — мобайл апп

React Native + Expo (SDK 57), expo-router, i18next (`mn` үндсэн, `en` хоёрдогч), Zustand.

## Бүтэц

```
src/app/            Дэлгэцүүд (expo-router: файл бүр = дэлгэц)
  _layout.tsx       Үндсэн stack, i18n, theme
  onboarding.tsx    Анхны танилцуулга + аюулгүй байдлын анхааруулга
  (tabs)/           Гараж · Оношлогоо · Шууд өгөгдөл · Тохиргоо
src/components/     Дахин ашиглах UI (Screen, Label, Card, Button, Segmented)
src/i18n/           Орчуулга: locales/mn.json, locales/en.json
src/store/          Zustand store-ууд (settings, garage)
src/theme/          Дизайн токенууд (өнгө, зай, бичвэр, DTC severity өнгө)
src/ble/            BLE: react-native-ble-plx → @obda/core BleLink, зөвшөөрөл, скан
```

UI-ийн бүх текст `src/i18n/locales/*.json`-д байна — дэлгэц дотор шууд текст бичихгүй.
`mn` ба `en` файлын түлхүүрүүд ижил байх ёстой (тест шалгана).

## Ажиллуулах

```bash
pnpm install                                   # repo-ийн root-оос
pnpm --filter @obda/mobile start               # Metro dev server
pnpm --filter @obda/mobile test                # логикийн тест (Vitest)
pnpm --filter @obda/mobile typecheck
pnpm --filter @obda/mobile bundle:check        # Metro-оор Android bundle үүсгэж шалгах
```

BLE (react-native-ble-plx) нь Expo Go-д байхгүй тул **dev build** шаардлагатай:
`npx expo run:android` (Android Studio) эсвэл `npx eas-cli@latest build --profile development`.

## BLE

- Зөвшөөрөл: Android 12+ — `BLUETOOTH_SCAN` (`neverForLocation`) + `BLUETOOTH_CONNECT`; Android 11 ба түүнээс доош —
  `ACCESS_FINE_LOCATION`; iOS — системийн асуулт (текст нь `app.json`-д).
- GATT профайл (`@obda/core` `selectGattProfile`): мэдэгдэж буй адаптерууд (FFF0, FFE0, Vgate iCar) — бүгд
  `verified: false`, бодит адаптераар (P0-07) шалгах хэрэгтэй; бусдад heuristic.
- `neverForLocation` нь ble-plx-ийн туршилтын тохиргоо — бодит Android 12+ утсан дээр шалгах.

## Симулятор горим (P1-18)

Dev build эсвэл засварын инженерийн горимд "Адаптер холбох" дэлгэцэнд симуляторын хэсэг гарна.
Компьютер дээр obdsim-ийг WebSocket-тэй асаагаад (`python -m obdsim --host 0.0.0.0 --ws-port 35080`) хаягийг
оруулна: Android эмулятороос `10.0.2.2:35080`, бодит утаснаас компьютерийн LAN IP. Апп нь React Native-ийн
буилт-ин WebSocket-ийг ашигладаг тул нэмэлт native модуль шаардахгүй (Expo Go-д ч ажиллана).
Release build-д Android cleartext (ws://) хаалттай тул симулятор горим зөвхөн dev build-д зориулагдсан. DTC арилгах урсгалыг `engine-off.yaml` тохиргоотой
simulator дээр бүрэн туршиж болно. Апп симуляторыг `AT#OBDSIM` handshake-аар таньдаг.

## Сервер, нэвтрэлт, T2 төхөөрөмж (P3-07)

- `EXPO_PUBLIC_API_URL` (жишээ нь `https://api.example.mn`; http зөвхөн `localhost`/`10.0.2.2`) build-д тохируулаагүй бол
  нэвтрэх ба "Төхөөрөмж (T2)" хэсэг "Сервер тохируулаагүй" гэж харуулна; оношлогоо, AI тайлбар офлайнаар ажилласаар.
- Локал backend-тэй турших: `NODE_ENV=development pnpm --filter @obda/backend start` (SMS код консолд гарна), дараа нь
  `EXPO_PUBLIC_API_URL=http://10.0.2.2:3000 pnpm --filter @obda/mobile start` (Android эмулятор).
- `src/api/` — backend client (zod, `ApiError`, timeout); `src/auth/` — утасны OTP нэвтрэлт, refresh token expo-secure-store-д
  (dev build шаардлагатай); `src/telematics/` — төхөөрөмж, телеметр, сэрэмжлүүлэг; `src/map/` — `MapView` (анхдагч нь
  API key-гүй статик харагдац).
- BLE-ээр төхөөрөмж тохируулах алхам hardware-ийг хүлээж байна (`docs/specs/device-provisioning.md §8`).

## Тэмдэглэл

- `metro.config.js`: `packages/*`-ийн TS эх код `./file.js` хэлбэрээр импорт хийдэг тул Metro-д `.js`
  өргөтгөлгүйгээр дахин хайх тохиргоо нэмсэн.
- Тохиргоо, гараж одоогоор санах ойд хадгалагдана; апп хаахад алга болно (локал сан дараагийн шатанд). Нэвтрэлт л secure store-д хадгалагдана.
- `app.json`-ийн `bundleIdentifier` / `package` (`mn.obda.assistant`) түр утга — эзэмшигч баталгаажуулна.
