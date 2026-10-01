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

Одоогоор Expo Go-оор нээж болно. BLE (P1-12) нэмэгдсэний дараа **dev build** шаардлагатай:
`npx expo run:android` (Android Studio) эсвэл `npx eas-cli@latest build --profile development`.

## Тэмдэглэл

- `metro.config.js`: `packages/*`-ийн TS эх код `./file.js` хэлбэрээр импорт хийдэг тул Metro-д `.js`
  өргөтгөлгүйгээр дахин хайх тохиргоо нэмсэн.
- Тохиргоо, гараж одоогоор санах ойд хадгалагдана; апп хаахад алга болно (локал сан дараагийн шатанд).
- `app.json`-ийн `bundleIdentifier` / `package` (`mn.obda.assistant`) түр утга — эзэмшигч баталгаажуулна.
