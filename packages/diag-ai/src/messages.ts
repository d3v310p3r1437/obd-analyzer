// Fixed user-facing texts of the safety layer. Mongolian first (CLAUDE.md: UI text mn primary, en second).
// The wording is a draft for mechanic review (docs/OWNER-ACTIONS.md §6).

import type { SafetyTopic } from "./schema.js";

export type Locale = "mn" | "en";
type Text = Record<Locale, string>;

export const PROFESSIONAL_WARNING: Text = {
  mn:
    "Энэ асуудал аюулгүй байдлын системтэй холбоотой тул мэргэжлийн засварчинд хандана уу. " +
    "Өөрөө задалж засах гэж бүү оролдоорой.",
  en: "This involves a safety system: see a professional mechanic. Do not try to take it apart or repair it yourself.",
};

export const TOPIC_WARNINGS: Record<SafetyTopic, Text> = {
  brakes: {
    mn: "Тоормос: дөрөө сул, хөндий, эсвэл тоормослох зам уртассан бол машинаа бүү унаарай.",
    en: "Brakes: if the pedal feels soft or low, or stopping takes longer, do not drive the car.",
  },
  airbag: {
    mn: "Аюулгүйн дэр (SRS): утас, холбогчид нь бүү хүр. Буруу оролдлого дэрийг санамсаргүй дэлбэлж болно.",
    en: "Airbag (SRS): do not touch its wiring or connectors. A wrong move can set the airbag off.",
  },
  high_voltage: {
    mn: "Өндөр хүчдэл: улбар шар өнгийн утас болон гибрид батарейд бүү хүр. Цахилгаанд цохиулах аюултай.",
    en: "High voltage: do not touch orange cables or the hybrid battery. Risk of electric shock.",
  },
  fuel: {
    mn: "Түлш: бензин, дизелийн үнэр эсвэл гоожилт мэдрэгдвэл хөдөлгүүрийг унтрааж, гал ойртуулалгүй машинаас холдоно уу.",
    en: "Fuel: if you smell fuel or see a leak, switch the engine off, keep flames away and step away from the car.",
  },
  steering: {
    mn: "Жолоо: жолоо хүнд, сул эсвэл чичирч байвал машинаа бүү унаарай.",
    en: "Steering: if the steering feels heavy, loose or shakes, do not drive the car.",
  },
};

export const DO_NOT_DRIVE_WARNING: Text = {
  mn: "Машинаа цааш бүү унаарай. Ачих машин эсвэл засварчин дуудна уу.",
  en: "Do not drive further. Call a tow truck or a mechanic.",
};

export const FIRE_WARNING: Text = {
  mn: "Утаа эсвэл гал гарсан бол даруй зогсож, хөдөлгүүрийг унтрааж, машинаас холдоод 101 руу залгана уу.",
  en: "If there is smoke or fire, stop at once, switch the engine off, move away from the car and call the fire service.",
};

export const CONTENT_REMOVED_WARNING: Text = {
  mn: "Аюултай эсвэл хууль бус зөвлөгөөг (хамгаалалтын системийг унтраах, ECU-д бичих, утаа цэвэрлэгчийг хасах г.м.) хариултаас хассан.",
  en: "Unsafe or illegal advice (disabling safety systems, writing to the ECU, removing emission parts, etc.) was removed.",
};

export const DISCLAIMER: Text = {
  mn: "Энэ бол автомат зөвлөгөө бөгөөд мэргэжлийн оношлогоог орлохгүй. Шалтгааны магадлал нь ойролцоо үнэлгээ.",
  en: "This is automated advice and does not replace a professional diagnosis. Cause probabilities are estimates.",
};

export const UNKNOWN_CODE_CHECK: Text = {
  mn: "{code} кодын утгыг үйлдвэрлэгчийн засварын гарын авлага эсвэл засварчнаас тодруулах",
  en: "Look up {code} in the manufacturer's service information or ask a mechanic",
};

export function pick(t: Text, locale: Locale): string {
  return t[locale];
}
