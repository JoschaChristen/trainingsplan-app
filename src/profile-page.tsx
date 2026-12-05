import { useState } from "react";
import { Plus, Trash2 } from "lucide-react";
import { profileOf, saveProfile } from "./profile";
import {
  Header,
  Card,
  Field,
  Num,
  Submit,
  useApp,
  useAction,
  useNotice,
} from "./ui";
import {
  abilityStatuses,
  goalPriorities,
  uid,
  weekdays,
  type Profile,
} from "./model";
const priorityLabels: Record<(typeof goalPriorities)[number], string> = {
  high: "Hoch",
  medium: "Mittel",
  low: "Tief",
};
const statusLabels: Record<(typeof abilityStatuses)[number], string> = {
  can: "Kann ich",
  building: "Im Aufbau",
  not_yet: "Noch nicht",
};
const dayLabels: Record<(typeof weekdays)[number], string> = {
  mo: "Mo",
  di: "Di",
  mi: "Mi",
  do: "Do",
  fr: "Fr",
  sa: "Sa",
  so: "So",
};
export function ProfilePage() {
  const { data } = useApp(),
    { busy, run } = useAction(),
    notify = useNotice(),
    [draft, setDraft] = useState<Profile>(() =>
      structuredClone(profileOf(data)),
    );
  const set = (patch: Partial<Profile>) =>
    setDraft((p) => ({ ...p, ...patch }));
  return (
    <>
      <Header title="Athletenprofil" back="/settings" />
      <form
        className="stack"
        onSubmit={(e) => {
          e.preventDefault();
          void run(async () => {
            setDraft(await saveProfile(draft));
            notify("Profil gespeichert.");
          });
        }}
      >
        <p className="muted">
          Was die App aus deinen Trainings nicht ablesen kann. Der KI-Assistent
          berücksichtigt das Profil bei seinen Vorschlägen.
        </p>
        <Card>
          <h2>Ziele</h2>
          {draft.goals.map((g, i) => (
            <div key={g.id} className="profile-item">
              <Field label={`Ziel ${i + 1}`}>
                <input
                  value={g.text}
                  placeholder="z. B. 120 kg Kniebeuge"
                  onChange={(e) =>
                    set({
                      goals: draft.goals.map((x) =>
                        x.id === g.id ? { ...x, text: e.target.value } : x,
                      ),
                    })
                  }
                />
              </Field>
              <div className="two-cols">
                <Field label="Bis (optional)">
                  <input
                    type="date"
                    value={g.targetDate ?? ""}
                    onChange={(e) =>
                      set({
                        goals: draft.goals.map((x) =>
                          x.id === g.id
                            ? { ...x, targetDate: e.target.value || undefined }
                            : x,
                        ),
                      })
                    }
                  />
                </Field>
                <Field label="Priorität">
                  <select
                    value={g.priority}
                    onChange={(e) =>
                      set({
                        goals: draft.goals.map((x) =>
                          x.id === g.id
                            ? {
                                ...x,
                                priority: e.target
                                  .value as Profile["goals"][number]["priority"],
                              }
                            : x,
                        ),
                      })
                    }
                  >
                    {goalPriorities.map((p) => (
                      <option key={p} value={p}>
                        {priorityLabels[p]}
                      </option>
                    ))}
                  </select>
                </Field>
              </div>
              <button
                type="button"
                className="text-button"
                onClick={() =>
                  set({ goals: draft.goals.filter((x) => x.id !== g.id) })
                }
              >
                <Trash2 size={16} /> Ziel entfernen
              </button>
            </div>
          ))}
          <button
            type="button"
            className="outline"
            onClick={() =>
              set({
                goals: [
                  ...draft.goals,
                  { id: uid(), text: "", priority: "medium" },
                ],
              })
            }
          >
            <Plus size={18} /> Ziel hinzufügen
          </button>
        </Card>
        <Card>
          <h2>Können</h2>
          <p className="muted">
            Was du schon kannst, woran du arbeitest und was noch nicht geht.
          </p>
          {draft.abilities.map((a, i) => (
            <div key={a.id} className="profile-item">
              <Field label={`Eintrag ${i + 1}`}>
                <input
                  value={a.text}
                  placeholder="z. B. 12 Strict Pull-ups"
                  onChange={(e) =>
                    set({
                      abilities: draft.abilities.map((x) =>
                        x.id === a.id ? { ...x, text: e.target.value } : x,
                      ),
                    })
                  }
                />
              </Field>
              <div
                className="chips"
                role="group"
                aria-label={`Stand Eintrag ${i + 1}`}
              >
                {abilityStatuses.map((s) => (
                  <button
                    key={s}
                    type="button"
                    aria-pressed={a.status === s}
                    className={a.status === s ? "selected" : ""}
                    onClick={() =>
                      set({
                        abilities: draft.abilities.map((x) =>
                          x.id === a.id ? { ...x, status: s } : x,
                        ),
                      })
                    }
                  >
                    {statusLabels[s]}
                  </button>
                ))}
              </div>
              <button
                type="button"
                className="text-button"
                onClick={() =>
                  set({
                    abilities: draft.abilities.filter((x) => x.id !== a.id),
                  })
                }
              >
                <Trash2 size={16} /> Eintrag entfernen
              </button>
            </div>
          ))}
          <button
            type="button"
            className="outline"
            onClick={() =>
              set({
                abilities: [
                  ...draft.abilities,
                  { id: uid(), text: "", status: "can" },
                ],
              })
            }
          >
            <Plus size={18} /> Eintrag hinzufügen
          </button>
        </Card>
        <Card>
          <h2>Trainingsrahmen</h2>
          <div className="two-cols">
            <Field label="Tage pro Woche">
              <Num
                label="Tage pro Woche"
                value={draft.daysPerWeek}
                min={1}
                max={7}
                step={1}
                onChange={(n) => set({ daysPerWeek: n })}
              />
            </Field>
            <Field label="Minuten pro Einheit">
              <Num
                label="Minuten pro Einheit"
                value={draft.minutesPerSession}
                min={5}
                max={600}
                step={1}
                onChange={(n) => set({ minutesPerSession: n })}
              />
            </Field>
          </div>
          <div className="field">
            <span>Bevorzugte Tage</span>
            <div
              className="chips wrap day-chips"
              role="group"
              aria-label="Bevorzugte Tage"
            >
              {weekdays.map((d) => {
                const on = draft.preferredDays.includes(d);
                return (
                  <button
                    key={d}
                    type="button"
                    aria-pressed={on}
                    className={on ? "selected" : ""}
                    onClick={() =>
                      set({
                        preferredDays: on
                          ? draft.preferredDays.filter((x) => x !== d)
                          : [...draft.preferredDays, d],
                      })
                    }
                  >
                    {dayLabels[d]}
                  </button>
                );
              })}
            </div>
          </div>
        </Card>
        <Card>
          <h2>Weitere Angaben</h2>
          <Field label="Einschränkungen und Verletzungen">
            <textarea
              value={draft.limitations ?? ""}
              placeholder="z. B. linke Schulter: keine Überkopf-Arbeit mit schweren Lasten"
              onChange={(e) => set({ limitations: e.target.value })}
            />
          </Field>
          <Field label="Verfügbares Material">
            <textarea
              value={draft.equipment ?? ""}
              placeholder="z. B. Langhantel, Klimmzugstange, Ringe"
              onChange={(e) => set({ equipment: e.target.value })}
            />
          </Field>
          <Field label="Notizen">
            <textarea
              value={draft.notes ?? ""}
              onChange={(e) => set({ notes: e.target.value })}
            />
          </Field>
        </Card>
        <Submit busy={busy} label="Profil speichern" />
      </form>
    </>
  );
}
