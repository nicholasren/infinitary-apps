import { inLanguage } from "@shared/i18n/current";
import * as m from "@shared/i18n/messages.generated";
import { wordSaidMarks } from "@shared/i18n/said";
import { remoteLoginWords } from "@shared/remoteLogin";
import { afterEach, describe, expect, it, vi } from "vitest";
import { HOME_APP, stops, world } from "../../../tests/helpers/computerUpdateWorld";
import { deferred } from "../../../tests/helpers/deferred";
import { CONTRACT_CHANGES } from "../connection/contractChanges";

/**
 * A joined Linux computer whose update order over the connection may meet a
 * system package with no copy of its own to replace (docs/devices.md,
 * "Updating"): nothing saves its crew's work or asks it anything before the
 * captain's click, and only the package route over Remote Login updates a
 * known package, on Ubuntu, with the password of its account there.
 */

/** A Linux computer from before its hello said whether it keeps a copy (`system-package-hello`). */
const BEFORE_PACKAGE_HELLO = CONTRACT_CHANGES.names.filter(
  (name) => name !== "system-package-hello",
);
const LINUX = { system: "linux", chip: "x64" } as const;

// Integration budget (docs/test-cohorts.md): real TLS on loopback, in
// computerUpdate.test.ts's world, whose polls wait out the rest of the budget.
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
    at.pairing.noteSystem(at.deviceId, LINUX);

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

  it("puts only the last refusal on its card, in the words of whoever reads it", async () => {
    const at = await world({ fromAnotherMac: true, nudge: true });
    at.start({ appVersion: "0.1.20", systemPackage: true });
    await expect.poll(() => at.nudged.raised.length).toBe(1);

    for (let attempt = 0; attempt < 2; attempt++)
      await expect(at.computers.update(at.deviceId)).rejects.toMatchObject({
        lines: remoteLoginWords.packageCopyMissing("Mac mini"),
      });
    const body = at.nudged.raised.at(-1)?.body ?? "";
    expect(body.split(m.devicesPackageOnly({ device: "Mac mini" })).length - 1).toBe(1);
    const german = inLanguage("de", () => wordSaidMarks(body));
    expect(german).toContain(inLanguage("de", () => m.devicesPackageOnlyCard()));
    expect(german).toContain(inLanguage("de", () => m.devicesPackageOnly({ device: "Mac mini" })));
  });
});

describe("an older joined Linux computer that does not say whether it keeps a copy", () => {
  it("waits for a click, with its crew left alone and a card that names both routes", async () => {
    const at = await world({ fromAnotherMac: true, nudge: true });
    const orders: string[] = [];
    at.start({
      appVersion: "0.1.20",
      changes: BEFORE_PACKAGE_HELLO,
      system: LINUX,
      update: async () => {
        orders.push("update");
        return { restarts: false, needsPackage: true };
      },
    });
    await expect.poll(() => at.nudged.raised.length).toBe(1);
    expect(at.view()?.systemPackage).toBe("maybe");
    expect(at.nudged.updates).toEqual([]);
    expect(at.nudged.raised[0]?.body).toContain(m.devicesPackageMaybeCard());
    expect(at.crew).toEqual([]);
    expect(orders).toEqual([]);
  });
});

describe("a Linux computer added by its address", () => {
  it("is still updated by itself over Remote Login, even on its system package", async () => {
    const at = await world({ fromAnotherMac: true, remoteLogin: "sam@box.local", nudge: true });
    at.start({ appVersion: "0.1.20", systemPackage: true, system: LINUX });
    await expect.poll(() => at.nudged.updates).toEqual([at.deviceId]);
    expect(at.overRemoteLogin).toEqual([at.deviceId]);
    expect(at.view()?.systemPackage).toBeUndefined();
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
    const old = at.start({ appVersion: "0.1.20", changes: BEFORE_PACKAGE_HELLO, update });
    await expect.poll(() => old.state().contact).toBe("in-reach");
    at.pairing.noteSystem(at.deviceId, LINUX);
    const updating = at.computers.update(at.deviceId).then(
      (answer) => answer,
      (error: unknown) => error,
    );
    await expect.poll(() => at.crew).toEqual([`paused ${at.deviceId}`]);
    // Updated by hand there while its work is saved, and its work started again.
    await old.stop();
    const updated = at.start({ appVersion: HOME_APP, update });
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

  it("is neither refused nor asked once it is brought there while its copy is prepared", async () => {
    const prepared = deferred<"failed">();
    const at = await world({ fromAnotherMac: true, prepare: () => prepared.promise });
    const orders: string[] = [];
    const update = async () => {
      orders.push("update");
      return { restarts: false } as const;
    };
    const old = at.start({ appVersion: "0.1.20", update });
    await expect.poll(() => old.state().contact).toBe("in-reach");
    const updating = at.computers.update(at.deviceId).then(
      (answer) => answer,
      (error: unknown) => error,
    );
    await expect.poll(() => at.crew).toEqual([`paused ${at.deviceId}`]);
    await old.stop();
    const updated = at.start({ appVersion: HOME_APP, update });
    await expect.poll(() => updated.state().contact).toBe("in-reach");
    prepared.resolve("failed");

    expect(await updating).toMatchObject({ id: at.deviceId, inReach: true });
    expect(orders).toEqual([]);
    expect(at.feed().at(-1)).toBe(
      remoteLoginWords.updated(at.view() ?? { name: "Mac mini" }, "running"),
    );
  });
});
