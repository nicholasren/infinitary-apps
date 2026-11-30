import * as m from "@shared/i18n/messages.generated";
import { remoteLoginWords } from "@shared/remoteLogin";
import { afterEach, describe, expect, it, vi } from "vitest";
import { HOME_APP, stops, world } from "../../../tests/helpers/computerUpdateWorld";
import { deferred } from "../../../tests/helpers/deferred";

/**
 * A joined Linux computer that runs Infinitary from its system package, with
 * no copy of its own to replace (docs/devices.md, "Updating"): only the
 * package route over Remote Login updates it. INF-7685 reproduced this Mac
 * pausing its crew with no time limit for an update that could never go
 * through there, refusing it even once the computer already ran this Mac's
 * version, and never saying the computer needs that route and its password.
 */

// Integration budget (docs/test-cohorts.md): real TLS on loopback, as
// computerUpdate.test.ts, whose world these share.
vi.setConfig({ testTimeout: 10_000 });

afterEach(async () => {
  for (const stop of stops.splice(0).reverse()) await stop();
});

describe("a joined Linux computer on its system package", () => {
  it("says so on the list, and the update by itself leaves it for the card, which names the package route and its password", async () => {
    const at = await world({ fromAnotherMac: true, nudge: true });
    const orders: string[] = [];
    at.start({
      appVersion: "0.1.20",
      systemPackage: true,
      update: async () => {
        orders.push("update");
        return { restarts: false, needsPackage: true };
      },
    });
    await expect.poll(() => at.nudged.raised.length).toBe(1);
    expect(at.nudged.updates).toEqual([]);
    expect(at.view()?.systemPackage).toBe(true);
    expect(at.nudged.raised[0]?.body).toContain(m.devicesPackageOnlyCard());
    expect(at.crew).toEqual([]);
    expect(orders).toEqual([]);
  });

  it("is refused at once without the package route, and offered it at once with it, its crew never paused and nothing asked of it", async () => {
    const prepare = vi.fn(async () => null);
    const at = await world({ fromAnotherMac: true, prepare });
    const orders: string[] = [];
    const worker = at.start({
      appVersion: "0.1.20",
      systemPackage: true,
      update: async () => {
        orders.push("update");
        return { restarts: false, needsPackage: true };
      },
    });
    await expect.poll(() => worker.state().contact).toBe("in-reach");
    at.pairing.noteSystem(at.deviceId, { system: "linux", chip: "x64" });

    await expect(at.computers.update(at.deviceId)).rejects.toMatchObject({
      lines: remoteLoginWords.packageCopyMissing("Mac mini"),
    });
    expect(at.feed()).toEqual(remoteLoginWords.packageCopyMissing("Mac mini"));
    // Loopback supplies no Remote Login candidate, so the address is asked.
    expect(await at.computers.update(at.deviceId, { packageFallback: true })).toEqual({
      asks: "package-address",
    });
    expect(at.crew).toEqual([]);
    expect(orders).toEqual([]);
    expect(prepare).not.toHaveBeenCalled();
  });
});

describe("a computer brought to this Mac's version while its work is saved", () => {
  it("is not asked to update, and the update says it runs this Mac's version", async () => {
    const save = deferred<"saved">();
    const at = await world({ fromAnotherMac: true, pauseTasks: () => save.promise });
    const orders: string[] = [];
    const update = async () => {
      orders.push("update");
      return { restarts: false, needsPackage: true } as const;
    };
    // An older Linux computer says nothing of its package, as INF-7685's did,
    // whatever system runs this test.
    const old = at.start({ appVersion: "0.1.20", systemPackage: false, update });
    await expect.poll(() => old.state().contact).toBe("in-reach");
    at.pairing.noteSystem(at.deviceId, { system: "linux", chip: "x64" });
    const updating = at.computers.update(at.deviceId).then(
      (answer) => answer,
      (error: unknown) => error,
    );
    await expect.poll(() => at.crew).toEqual([`paused ${at.deviceId}`]);
    // Updated by hand there while its work is saved, and its work started again.
    await old.stop();
    const updated = at.start({ appVersion: HOME_APP, systemPackage: false, update });
    await expect.poll(() => updated.state().contact).toBe("in-reach");
    save.resolve("saved");

    expect(await updating).toMatchObject({ id: at.deviceId, inReach: true });
    expect(at.view()?.otherVersion).toBeUndefined();
    expect(orders).toEqual([]);
    expect(at.feed().at(-1)).toBe(
      remoteLoginWords.updated(at.view() ?? { name: "Mac mini" }, "running"),
    );
    expect(at.crew).toEqual([`paused ${at.deviceId}`, `resumed ${at.deviceId}`]);
  });
});
