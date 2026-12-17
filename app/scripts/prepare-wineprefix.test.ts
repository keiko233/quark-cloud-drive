import { expect, test } from "bun:test";
import { resolveContainerEngine } from "./prepare-wineprefix.ts";

test("container engine prefers a usable Podman", async () => {
  expect(
    await resolveContainerEngine(undefined, () => true, async () => true),
  ).toEqual(["podman"]);
  expect(
    await resolveContainerEngine(
      undefined,
      () => true,
      async (command) => command[0] === "sudo",
    ),
  ).toEqual(["sudo", "-n", "podman"]);
  expect(
    await resolveContainerEngine(undefined, () => false, async () => true),
  ).toEqual([
    "sudo",
    "docker",
  ]);
});

test("CONTAINER_ENGINE overrides auto-detection", async () => {
  expect(
    await resolveContainerEngine("sudo podman", () => false, async () => false),
  ).toEqual([
    "sudo",
    "podman",
  ]);
  expect(
    await resolveContainerEngine(" docker ", () => true, async () => true),
  ).toEqual(["docker"]);
  expect(
    await resolveContainerEngine("", () => true, async () => true),
  ).toEqual(["podman"]);
});
