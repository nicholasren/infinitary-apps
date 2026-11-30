import { afterEach, describe, expect, it, vi } from "vitest";
import * as platform from "../platform";
import { runsSystemPackage } from "./update";

/**
 * Whether a computer's hello says it keeps no copy of its own for the update
 * order to replace (`system-package-hello`; docs/devices.md, "Updating"),
 * read from what joining recorded there (`readInstalled`).
 */

const DATA_DIR = "/home/sam/.local/share/infinitary/work";
const SYSTEMD_UNIT = {
  label: "infinitary-work.service",
  file: "/home/sam/.config/systemd/user/infinitary-work.service",
};

afterEach(() => {
  vi.restoreAllMocks();
});

describe("a computer's own copy, as its hello says", () => {
  it("a Linux computer that joined on Ubuntu's package keeps none", () => {
    vi.spyOn(platform, "hostPlatform").mockReturnValue("linux");
    expect(
      runsSystemPackage(
        { dataDir: DATA_DIR, background: null },
        { service: SYSTEMD_UNIT, app: null },
      ),
    ).toBe(true);
  });

  it("a Linux computer that keeps its AppImage keeps one", () => {
    vi.spyOn(platform, "hostPlatform").mockReturnValue("linux");
    expect(
      runsSystemPackage(
        { dataDir: DATA_DIR, background: null },
        { service: SYSTEMD_UNIT, app: "/home/sam/.local/share/infinitary/Infinitary.AppImage" },
      ),
    ).toBe(false);
  });

  it("a Mac never says it, whatever it keeps", () => {
    vi.spyOn(platform, "hostPlatform").mockReturnValue("darwin");
    expect(
      runsSystemPackage(
        { dataDir: "/Users/sam/Library/Application Support/Infinitary/work", background: null },
        { service: null, app: null },
      ),
    ).toBe(false);
  });
});
