import { test, expect } from "@playwright/test";
import { dump, open, watchErrors } from "./helpers";

test("athlete profile is saved, survives a reload and reaches the backup", async ({
  page,
}) => {
  const errors = watchErrors(page);
  await open(page, "/settings");
  await expect(page.getByText("Noch leer.")).toBeVisible();
  await page.getByRole("link", { name: /Athletenprofil/ }).click();
  await expect(page.locator("h1")).toHaveText("Athletenprofil");

  await page.getByRole("button", { name: "Ziel hinzufügen" }).click();
  await page.getByLabel("Ziel 1").fill("120 kg Kniebeuge");
  await page.getByLabel("Priorität").selectOption("high");
  await page.getByRole("button", { name: "Eintrag hinzufügen" }).click();
  await page.getByLabel("Eintrag 1", { exact: true }).fill("Muscle-up");
  await page
    .getByRole("group", { name: "Stand Eintrag 1" })
    .getByRole("button", { name: "Noch nicht" })
    .click();
  // An empty row is dropped on save instead of blocking it.
  await page.getByRole("button", { name: "Eintrag hinzufügen" }).click();
  await page.getByLabel("Tage pro Woche").fill("3");
  await page
    .getByRole("group", { name: "Bevorzugte Tage" })
    .getByRole("button", { name: "Mo" })
    .click();
  await page.getByLabel("Einschränkungen und Verletzungen").fill("Schulter");
  await page.getByRole("button", { name: "Profil speichern" }).click();
  await expect(page.locator(".toast")).toContainText("Profil gespeichert");

  await page.reload();
  await open(page, "/profile");
  await expect(page.getByLabel("Ziel 1")).toHaveValue("120 kg Kniebeuge");
  await expect(page.getByLabel("Eintrag 1", { exact: true })).toHaveValue(
    "Muscle-up",
  );
  await expect(page.getByLabel("Eintrag 2", { exact: true })).toHaveCount(0);
  await expect(page.getByLabel("Tage pro Woche")).toHaveValue("3");
  await expect(
    page
      .getByRole("group", { name: "Bevorzugte Tage" })
      .getByRole("button", { name: "Mo" }),
  ).toHaveAttribute("aria-pressed", "true");

  const d = await dump(page);
  expect(d.profile).toHaveLength(1);
  expect(d.profile[0]).toMatchObject({
    goals: [{ text: "120 kg Kniebeuge", priority: "high" }],
    abilities: [{ text: "Muscle-up", status: "not_yet" }],
    daysPerWeek: 3,
    preferredDays: ["mo"],
    limitations: "Schulter",
  });
  await open(page, "/settings");
  await expect(page.getByText("Zuletzt geändert")).toBeVisible();
  expect(errors).toEqual([]);
});
