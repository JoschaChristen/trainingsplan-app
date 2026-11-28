import { afterEach, beforeEach, describe, expect, it } from "vitest";
import Dexie from "dexie";
import { TrainingDB, db, readData, seed } from "./db";
import { cleanProfile, emptyProfile, profileOf, saveProfile } from "./profile";
import { importData, makeBackup } from "./import-export";
import { summarize } from "./ai";
import { type Profile } from "./model";

const filled = (): Profile => ({
  ...emptyProfile(),
  goals: [
    {
      id: "g1",
      text: "  120 kg Kniebeuge ",
      targetDate: "2027-06-30",
      priority: "high",
    },
    { id: "g2", text: "   ", priority: "medium" },
  ],
  abilities: [
    { id: "a1", text: "12 Strict Pull-ups", status: "can" },
    { id: "a2", text: "Muscle-up", status: "not_yet" },
    { id: "a3", text: "", status: "building" },
  ],
  limitations: "Linke Schulter",
  equipment: "  ",
  daysPerWeek: 3,
  minutesPerSession: 75,
  preferredDays: ["fr", "mo", "mi"],
});

describe("athlete profile", () => {
  beforeEach(async () => {
    await db.delete();
    await db.open();
    await seed();
  });
  afterEach(async () => {
    await db.delete();
  });

  it("drops empty rows, trims texts and orders the preferred days", () => {
    const p = cleanProfile(filled(), "2026-11-28T10:00:00.000Z");
    expect(p.goals).toEqual([
      {
        id: "g1",
        text: "120 kg Kniebeuge",
        targetDate: "2027-06-30",
        priority: "high",
      },
    ]);
    expect(p.abilities.map((a) => a.id)).toEqual(["a1", "a2"]);
    expect(p.equipment).toBeUndefined();
    expect(p.preferredDays).toEqual(["mo", "mi", "fr"]);
    expect(p.updatedAt).toBe("2026-11-28T10:00:00.000Z");
  });

  it("rejects values outside the allowed range", () => {
    expect(() => cleanProfile({ ...filled(), daysPerWeek: 8 })).toThrow();
    expect(() =>
      cleanProfile({
        ...filled(),
        goals: [
          { id: "g", text: "Ziel", targetDate: "30.06.2027", priority: "high" },
        ],
      }),
    ).toThrow();
  });

  it("saves a single row and reads it back", async () => {
    expect(profileOf(await readData())).toEqual(emptyProfile());
    await saveProfile(filled());
    await saveProfile({ ...filled(), daysPerWeek: 4 });
    const d = await readData();
    expect(d.profile).toHaveLength(1);
    expect(profileOf(d).daysPerWeek).toBe(4);
  });

  it("round-trips through a backup and accepts backups without a profile", async () => {
    await saveProfile(filled());
    const backup = makeBackup(await readData());
    expect(backup.data.profile).toHaveLength(1);
    await db.profile.clear();
    await importData(backup.data, "merge");
    expect(profileOf(await readData()).goals[0].text).toBe("120 kg Kniebeuge");

    const { profile: _profile, ...old } = backup.data;
    await importData(old as never, "merge");
    expect((await readData()).profile).toHaveLength(1);
    await importData(old as never, "replace");
    expect((await readData()).profile).toEqual([]);
  });

  it("is part of the AI summary without its bookkeeping fields", async () => {
    expect(summarize(await readData()).profile).toBeUndefined();
    await saveProfile(filled());
    const profile = summarize(await readData()).profile;
    expect(profile?.goals[0].text).toBe("120 kg Kniebeuge");
    expect(profile).not.toHaveProperty("id");
    expect(profile).not.toHaveProperty("updatedAt");
  });
});

describe("schema migration to version 3", () => {
  it("keeps version 2 data and adds an empty profile table", async () => {
    const name = "MigrationV2Test";
    const v2 = new Dexie(name);
    v2.version(1).stores({
      exercises: "id,name,category,archived",
      sessions: "id,date,cycleId",
      sessionExercises: "id,sessionId,exerciseId",
      sets: "id,exerciseId,date,sessionExerciseId",
      oneRms: "id,exerciseId,date",
      cycles: "id,status",
      days: "id,cycleId",
      entries: "id,cycleId,dayId",
      cells: "id,entryId,[entryId+week]",
      skills: "id",
      stages: "id,skillId",
      aiRuns: "id,kind,createdAt",
      settings: "id",
    });
    v2.version(2).stores({ blocks: "id,sessionId" });
    await v2.table("sessions").add({ id: "s", date: "2026-11-01" });
    await v2
      .table("blocks")
      .add({ id: "b", sessionId: "s", order: 0, format: "amrap", minutes: 12 });
    v2.close();
    const v3 = new TrainingDB(name);
    const d = await readData(v3);
    expect(d.sessions).toEqual([{ id: "s", date: "2026-11-01" }]);
    expect(d.blocks).toHaveLength(1);
    expect(d.profile).toEqual([]);
    expect(v3.verno).toBe(3);
    await v3.delete();
  });
});
