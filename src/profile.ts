import { db } from "./db";
import { profileSchema, weekdays, type Data, type Profile } from "./model";
export const emptyProfile = (): Profile => ({
  id: "profile",
  goals: [],
  abilities: [],
  preferredDays: [],
  updatedAt: "",
});
const trimmed = (s: string | undefined) => s?.trim() || undefined;
// Drops empty rows and blank texts, so a half-filled form still saves.
export function cleanProfile(p: Profile, now = new Date().toISOString()) {
  return profileSchema.parse({
    ...p,
    goals: p.goals
      .map((g) => ({
        ...g,
        text: g.text.trim(),
        targetDate: g.targetDate || undefined,
      }))
      .filter((g) => g.text),
    abilities: p.abilities
      .map((a) => ({ ...a, text: a.text.trim() }))
      .filter((a) => a.text),
    limitations: trimmed(p.limitations),
    equipment: trimmed(p.equipment),
    notes: trimmed(p.notes),
    preferredDays: weekdays.filter((d) => p.preferredDays.includes(d)),
    updatedAt: now,
  });
}
export async function saveProfile(p: Profile, database = db) {
  const clean = cleanProfile(p);
  await database.profile.put(clean);
  return clean;
}
export const profileOf = (d: Data) => d.profile[0] ?? emptyProfile();
